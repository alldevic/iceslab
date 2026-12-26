import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { TEMPLATE_TYPES, type TemplateType } from '@iceslab/shared';
import { buildXrayJson, buildXrayJsonArray, type XrayJsonBuildOpts } from './xrayjson.js';
import type { SubscriptionEndpoint } from '../subscription.formats.js';
import { openFrame, readFrame, type XrayOutboundsForm } from '../subscription.frames.js';
import { checkTemplateBody, TemplateInvalidError } from '../../subscription-templates/templates.parse.js';
import { importTemplate } from '../../subscription-templates/templates.import.js';
import { DEFAULT_TEMPLATE_BODIES } from '../../subscription-templates/templates.defaults.js';
import { dryRun } from '../../subscription-templates/templates.dryrun.js';

/**
 * m31.1: the two forms of a proxy outbound's `settings`. Xray 26.12.22 refuses
 * the nested `vnext` / `servers` lists; cores before 25.9.11 do not read the
 * flat keys. Which one is written is asked of `?outbounds=`, then of the
 * template, and is nested otherwise.
 */

const UUID = '11111111-1111-4111-8111-111111111111';
// base64url of 32 bytes: the core loads a key, not any string.
const PUBLIC_KEY = 'aWNlc2xhYi1kcnlydW4tcmVhbGl0eS1maXh0dXJlLTA';

const node = (over: Record<string, unknown>): SubscriptionEndpoint =>
  ({
    protocol: 'xray', nodeId: 'n', nodeName: 'n', host: 'n.example.com', port: 443, uri: '', uuid: UUID,
    publicKey: PUBLIC_KEY, shortId: '0123abcd', sni: 'www.example.com', flow: '', fingerprint: 'chrome',
    network: 'raw', subprotocol: 'vless', securityLayer: 'default', ...over,
  }) as unknown as SubscriptionEndpoint;

const door = (subprotocol: 'socks' | 'http', host = 'tg.example.com'): SubscriptionEndpoint =>
  ({ protocol: 'xray', subprotocol, nodeId: 'n', nodeName: subprotocol, host, port: 1080, uri: '', username: 'bob', password: 'pw' }) as unknown as SubscriptionEndpoint;

type Outbound = { protocol: string; settings: Record<string, unknown>; streamSettings?: unknown };
const proxyOf = (e: SubscriptionEndpoint, opts: XrayJsonBuildOpts = {}): Outbound =>
  (JSON.parse(buildXrayJson([e], opts)) as { outbounds: Outbound[] }).outbounds[0]!;

const server = { address: 'n.example.com', port: 443 };
const tg = { address: 'tg.example.com', port: 1080 };

describe('the two forms of an outbound, per protocol', () => {
  const cases: [string, SubscriptionEndpoint, Record<string, unknown>, Record<string, unknown>][] = [
    [
      'vless',
      node({}),
      { vnext: [{ ...server, users: [{ id: UUID, encryption: 'none' }] }] },
      { ...server, id: UUID, encryption: 'none' },
    ],
    [
      'vless with vision',
      node({ flow: 'xtls-rprx-vision' }),
      { vnext: [{ ...server, users: [{ id: UUID, encryption: 'none', flow: 'xtls-rprx-vision' }] }] },
      { ...server, id: UUID, encryption: 'none', flow: 'xtls-rprx-vision' },
    ],
    [
      'vmess',
      node({ subprotocol: 'vmess', securityLayer: 'tls' }),
      { vnext: [{ ...server, users: [{ id: UUID, security: 'auto', alterId: 0 }] }] },
      { ...server, id: UUID, security: 'auto', alterId: 0 },
    ],
    [
      'trojan',
      node({ subprotocol: 'trojan', securityLayer: 'tls' }),
      { servers: [{ ...server, password: UUID }] },
      { ...server, password: UUID },
    ],
    ['socks', door('socks'), { servers: [{ ...tg, users: [{ user: 'bob', pass: 'pw' }] }] }, { ...tg, user: 'bob', pass: 'pw' }],
    ['http', door('http'), { servers: [{ ...tg, users: [{ user: 'bob', pass: 'pw' }] }] }, { ...tg, user: 'bob', pass: 'pw' }],
  ];

  it.each(cases)('%s', (_name, e, nested, flat) => {
    expect(proxyOf(e).settings).toEqual(nested);
    expect(proxyOf(e, { outbounds: 'nested' }).settings).toEqual(nested);
    const out = proxyOf(e, { outbounds: 'flat' });
    expect(out.settings).toEqual(flat);
    // Only the settings differ.
    expect({ ...out, settings: null }).toEqual({ ...proxyOf(e), settings: null });
  });

  it('asked for nested, the documents are byte for byte those asked for nothing', () => {
    const eps = [node({}), node({ nodeId: 'm', subprotocol: 'trojan', securityLayer: 'tls' }), door('socks')];
    expect(buildXrayJson(eps, { outbounds: 'nested' })).toBe(buildXrayJson(eps));
    expect(buildXrayJsonArray(eps, { outbounds: 'nested' })).toBe(buildXrayJsonArray(eps));
  });

  it('hysteria is the same in both', () => {
    const hy = { protocol: 'hysteria', nodeId: 'h', nodeName: 'hy', host: 'hy.example.com', port: 443, password: 'p', uri: '' } as unknown as SubscriptionEndpoint;
    expect(buildXrayJsonArray([hy], { outbounds: 'flat' })).toBe(buildXrayJsonArray([hy]));
  });
});

const XRAY_TYPES = ['xray-json', 'xray-json-array'] as const;
const marked = (type: (typeof XRAY_TYPES)[number], outbounds: XrayOutboundsForm): string =>
  JSON.stringify({ ...JSON.parse(DEFAULT_TEMPLATE_BODIES[type]), iceslab: { routing: 'preset', outbounds } });

describe('iceslab.outbounds', () => {
  const build = (type: (typeof XRAY_TYPES)[number], opts: XrayJsonBuildOpts): Outbound => {
    const doc = JSON.parse((type === 'xray-json' ? buildXrayJson : buildXrayJsonArray)([node({})], opts)) as unknown;
    return ((Array.isArray(doc) ? doc[0] : doc) as { outbounds: Outbound[] }).outbounds[0]!;
  };

  it.each(XRAY_TYPES)('%s: the template picks the form, the address wins over it, the key stays inside', (type) => {
    const flat = readFrame(type, marked(type, 'flat'));
    const nested = readFrame(type, marked(type, 'nested'));
    expect(build(type, { frame: flat }).settings.address).toBe('n.example.com');
    expect(build(type, { frame: flat, outbounds: 'nested' }).settings.vnext).toBeDefined();
    expect(build(type, { frame: nested }).settings.vnext).toBeDefined();
    expect(build(type, { frame: nested, outbounds: 'flat' }).settings.address).toBe('n.example.com');
    const render = type === 'xray-json' ? buildXrayJson : buildXrayJsonArray;
    expect(render([node({})], { frame: flat })).not.toContain('iceslab');
    expect(openFrame(flat).outbounds).toBe('flat');
    expect(openFrame(readFrame(type, DEFAULT_TEMPLATE_BODIES[type])).outbounds).toBeUndefined();
  });

  it.each(XRAY_TYPES)('%s: the dry run renders the form the template asks for', async (type) => {
    const saved = process.env.XRAY_BIN;
    process.env.XRAY_BIN = '';
    try {
      expect((await dryRun(type, marked(type, 'flat'))).rendered).not.toContain('"vnext"');
      expect((await dryRun(type, marked(type, 'nested'))).rendered).toContain('"vnext"');
    } finally {
      if (saved === undefined) delete process.env.XRAY_BIN;
      else process.env.XRAY_BIN = saved;
    }
  });

  const refusal = (type: TemplateType, body: string): TemplateInvalidError | null => {
    try {
      checkTemplateBody(type, body);
      return null;
    } catch (err) {
      if (err instanceof TemplateInvalidError) return err;
      throw err;
    }
  };

  it('is taken by the two xray types and refused with its line by the others', () => {
    for (const type of TEMPLATE_TYPES) {
      const json = type === 'singbox' || type === 'xray-json' || type === 'xray-json-array';
      const body = json ? '{\n  "iceslab": {\n    "outbounds": "flat"\n  }\n}\n' : 'iceslab:\n  routing: preset\n  outbounds: flat\nproxies:\n';
      const r = refusal(type, body);
      if (type === 'xray-json' || type === 'xray-json-array') expect(r, type).toBeNull();
      else {
        expect(r?.message, type).toContain('iceslab.outbounds is not a key the panel reads');
        expect(r?.line, type).toBe(3);
      }
    }
  });

  it('refuses any other value with its line', () => {
    for (const value of ['"Flat"', '"servers"', 'true']) {
      const r = refusal('xray-json', `{\n  "iceslab": {\n    "outbounds": ${value}\n  }\n}\n`);
      expect(r?.message, value).toContain('"flat" or "nested"');
      expect(r?.line, value).toBe(3);
    }
  });

  it('a file imported without a type may carry it', () => {
    const body = '{ "iceslab": { "outbounds": "flat" }, "outbounds": [{ "protocol": "freedom", "tag": "direct" }] }';
    expect(importTemplate(body)).toEqual({ body, type: null });
    expect(() => importTemplate(body, 'singbox')).toThrow('iceslab.outbounds');
  });
});

// ------------------------------------------------------------ the cores

const XRAY_BIN = process.env.XRAY_BIN ?? '';
const XRAY_NEXT_BIN = process.env.XRAY_NEXT_BIN ?? '';

const run = promisify(execFile);

/** `xray run -test`: null when the core takes the file, else what it said. */
async function coreSays(bin: string, file: string): Promise<string | null> {
  try {
    await run(bin, ['run', '-test', '-c', file], { timeout: 30_000 });
    return null;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || String(e.message);
  }
}

/** `items` through `fn`, `width` at a time: a core takes about a second to start. */
async function pooled<T, R>(items: readonly T[], width: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

const PROTOCOLS = ['vless', 'vmess', 'trojan'] as const;
const NETWORKS = ['raw', 'ws', 'httpupgrade', 'xhttp', 'grpc', 'kcp'] as const;
const SECURITY = ['none', 'tls', 'default'] as const;

// A public address, not a name: 26.12.22 judges a plaintext outbound by it.
const PUBLIC_IP = '8.8.8.8';

interface Case {
  name: string;
  subprotocol: string;
  network: string;
  security: string;
  endpoint: SubscriptionEndpoint;
  opts?: XrayJsonBuildOpts;
}

const CASES: Case[] = [
  ...PROTOCOLS.flatMap((subprotocol) =>
    NETWORKS.flatMap((network) =>
      SECURITY.map((securityLayer): Case => {
        const security = securityLayer === 'default' ? 'reality' : securityLayer;
        return {
          name: `${subprotocol}/${network}/${security}`,
          subprotocol,
          network,
          security,
          endpoint: node({
            host: PUBLIC_IP, subprotocol, network, securityLayer, path: '/x', hostHeader: 'www.example.com',
            serviceName: 'svc', alpn: ['h2'],
          }),
        };
      }),
    ),
  ),
  { name: 'vless/raw/reality+vision', subprotocol: 'vless', network: 'raw', security: 'reality', endpoint: node({ host: PUBLIC_IP, flow: 'xtls-rprx-vision' }) },
  { name: 'vless/raw/reality+fragment', subprotocol: 'vless', network: 'raw', security: 'reality', endpoint: node({ host: PUBLIC_IP }), opts: { tlsFragment: true } },
  { name: 'vless/ws/tls+allowInsecure', subprotocol: 'vless', network: 'ws', security: 'tls', endpoint: node({ host: PUBLIC_IP, network: 'ws', securityLayer: 'tls', allowInsecure: true }) },
  { name: 'socks', subprotocol: 'socks', network: 'raw', security: 'none', endpoint: door('socks', PUBLIC_IP) },
  { name: 'http', subprotocol: 'http', network: 'raw', security: 'none', endpoint: door('http', PUBLIC_IP) },
];

type Core = '26.3.27' | '26.12.22';

/** What a core refuses whatever the form, by name and with its reason. A listed
 *  case that starts loading fails the test: take it off the list then. */
function knownRefusal(c: Case, core: Core): RegExp | null {
  if (c.name === 'vless/ws/tls+allowInsecure') return /"allowInsecure" has been removed/;
  if (c.security === 'reality' && ['ws', 'httpupgrade', 'kcp'].includes(c.network)) return /REALITY only supports RAW, XHTTP and gRPC/;
  if (core === '26.12.22' && c.security === 'none' && (c.subprotocol === 'vless' || c.subprotocol === 'trojan')) {
    return /prohibited unless the server address is a private IP or domain/;
  }
  // Our `kcpSettings.header` of type none; 26.12.22 takes it again.
  if (core === '26.3.27' && c.network === 'kcp') return /mkcp header & seed has been removed/;
  return null;
}

// What 26.12.22 says to a `vnext` or a `servers` list.
const NESTED_REFUSED = /"settings\.(vnext|servers)" has been removed/;

describe.skipIf(!XRAY_BIN || !XRAY_NEXT_BIN)('the cores take each form as far as they should (run -test)', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'iceslab-outbounds-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const answers = async (bin: string, form: XrayOutboundsForm): Promise<(string | null)[]> =>
    pooled(CASES, 8, async (c, i) => {
      const file = join(dir, `${form}-${bin === XRAY_BIN ? 'a' : 'b'}-${i}.json`);
      const config = buildXrayJson([c.endpoint], { ...c.opts, outbounds: form });
      // A case the builder left out would load and prove nothing.
      expect((JSON.parse(config) as { outbounds: Outbound[] }).outbounds[0]!.protocol, c.name).toBe(c.subprotocol);
      await writeFile(file, config);
      return coreSays(bin, file);
    });

  const verdicts = (said: (string | null)[], core: Core): void => {
    const wrong = CASES.flatMap((c, i) => {
      const expected = knownRefusal(c, core);
      const got = said[i];
      if (!expected) return got === null ? [] : [`${c.name}: refused: ${got!.slice(-300)}`];
      if (got === null) return [`${c.name}: listed as refused (${expected}), and it loads`];
      return expected.test(got!) ? [] : [`${c.name}: refused for another reason than ${expected}: ${got!.slice(-300)}`];
    });
    expect(wrong).toEqual([]);
  };

  it.each([
    ['nested', '26.3.27'],
    ['flat', '26.3.27'],
    ['flat', '26.12.22'],
  ] as const)('%s on %s', async (form, core) => {
    verdicts(await answers(core === '26.3.27' ? XRAY_BIN : XRAY_NEXT_BIN, form), core);
  }, 60_000);

  it('nested on 26.12.22 is refused, every case (the control)', async () => {
    const said = await answers(XRAY_NEXT_BIN, 'nested');
    expect(CASES.filter((_, i) => said[i] === null).map((c) => c.name)).toEqual([]);
    // And for the form itself wherever nothing else is wrong with the case.
    const other = CASES.flatMap((c, i) => (knownRefusal(c, '26.12.22') || NESTED_REFUSED.test(said[i] ?? '') ? [] : [`${c.name}: ${said[i]?.slice(-300)}`]));
    expect(other).toEqual([]);
  }, 60_000);

  it('the whole documents with nodes in the flat form load on both', async () => {
    // Names, not addresses, and no kind a core above refuses.
    const nodes = [
      node({ nodeId: '1', nodeName: 'reality', flow: 'xtls-rprx-vision' }),
      node({ nodeId: '2', nodeName: 'ws', subprotocol: 'trojan', network: 'ws', path: '/w', securityLayer: 'tls' }),
      node({ nodeId: '3', nodeName: 'vmess', subprotocol: 'vmess', network: 'grpc', serviceName: 'svc', securityLayer: 'tls' }),
      { ...door('socks'), nodeId: '4' },
      { ...door('http'), nodeId: '5' },
      { protocol: 'hysteria', nodeId: '6', nodeName: 'hy', host: 'hy.example.com', port: 443, password: 'p', uri: '' } as unknown as SubscriptionEndpoint,
    ] as SubscriptionEndpoint[];
    // The split preset names geo categories: only where the core has the files.
    const geo = existsSync(join(process.env.XRAY_LOCATION_ASSET ?? dirname(XRAY_BIN), 'geosite.dat'));
    const opts: XrayJsonBuildOpts = {
      outbounds: 'flat', tlsFragment: true, bundle: 'balancer', ...(geo ? { routingPreset: 'ru-split' as const } : {}),
    };
    const documents = [
      buildXrayJson(nodes, opts),
      ...(JSON.parse(buildXrayJsonArray(nodes, opts)) as unknown[]).map((c) => JSON.stringify(c)),
    ];
    expect(documents).toHaveLength(1 + nodes.length);
    const jobs = documents.flatMap((config, i) => [XRAY_BIN, XRAY_NEXT_BIN].map((bin, j) => ({ bin, config, file: `doc-${i}-${j}.json` })));
    const said = await pooled(jobs, 8, async (job) => {
      const file = join(dir, job.file);
      await writeFile(file, job.config);
      const answer = await coreSays(job.bin, file);
      return answer === null ? null : `${job.file}: ${answer.slice(-300)}`;
    });
    expect(said.filter((s) => s !== null)).toEqual([]);
  }, 60_000);
});
