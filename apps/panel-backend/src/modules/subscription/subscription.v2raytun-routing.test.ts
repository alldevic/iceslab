import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ResolvedPreset } from '../routing-presets/routing-presets.resolve.js';
import {
  buildV2raytunRouting,
  geositeTagsOf,
  resetV2raytunRoutingMemo,
  ROUTING_HEADER_MAX,
  type V2raytunRoutingInput,
} from './subscription.v2raytun-routing.js';

/** The v2rayTun `routing` header: what is in it, what fits, and that xray takes it. */

interface Rule {
  type: string;
  outboundTag: string;
  __id__: string;
  __name__: string;
  domain?: string[];
  domainMatcher?: string;
  ip?: string[];
  port?: string;
  network?: string;
}
interface Routing {
  domainStrategy: string;
  id: string;
  balancers: unknown[];
  domainMatcher: string;
  name: string;
  rules: Rule[];
}

const RU_SPLIT: ResolvedPreset = { kind: 'builtin', id: 'ru-split' };

/** The size of the customer's case: two categories, about 1600 domains, many under .ru. */
const categoryRu = [
  'domain:ru',
  'domain:su',
  'domain:xn--p1ai',
  'domain:moscow',
  ...Array.from({ length: 700 }, (_, i) => `domain:site-${i}.ru`),
  ...Array.from({ length: 800 }, (_, i) => `domain:service-number-${i}.example.com`),
  'full:www.under-zone.ru',
  'keyword:ruword',
  'regexp:^a\\.example$',
];
const govRu = ['domain:ru', 'domain:gosuslugi.ru', 'domain:gov-outside.example.org'];
const categories = { key: 'geosite|sha1|category-gov-ru,category-ru', domains: { 'category-ru': categoryRu, 'category-gov-ru': govRu } };

const operator = {
  block: ['ads.example.net', 'geosite:category-ads-all'],
  direct: Array.from({ length: 36 }, (_, i) => `bank-${i}.example.net`),
  proxy: ['full:ipv4.icanhazip.com', 'keyword:openai'],
};

const input = (over: Partial<V2raytunRoutingInput> = {}): V2raytunRoutingInput => ({
  name: 'My VPN',
  directTag: 'direct',
  lists: operator,
  preset: RU_SPLIT,
  categories,
  ...over,
});

function decoded(over: Partial<V2raytunRoutingInput> = {}): { header: string; obj: Routing } {
  const built = buildV2raytunRouting(input(over));
  if (built.header === null) throw new Error(`no header, ${built.bytes} bytes`);
  return { header: built.header, obj: JSON.parse(Buffer.from(built.header, 'base64').toString('utf8')) as Routing };
}

const domainsOf = (o: Routing) => o.rules.flatMap((r) => r.domain ?? []);

beforeEach(() => resetV2raytunRoutingMemo());

describe('buildV2raytunRouting', () => {
  it('has the shape of the official example and fits the limit, filled almost to it', () => {
    const { header, obj } = decoded();
    expect(header.length).toBeLessThanOrEqual(ROUTING_HEADER_MAX);
    expect(header.length).toBeGreaterThan(ROUTING_HEADER_MAX - 100);
    expect(header).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(Object.keys(obj)).toEqual(['domainStrategy', 'id', 'balancers', 'domainMatcher', 'name', 'rules']);
    expect(obj).toMatchObject({ domainStrategy: 'IPOnDemand', balancers: [], domainMatcher: 'hybrid', name: 'My VPN' });
    expect(JSON.stringify(obj)).not.toContain('geosite:');
    for (const r of obj.rules) {
      expect(r.type).toBe('field');
      expect(r.__id__).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(r.__name__.length).toBeGreaterThan(0);
      expect(r.domain === undefined).toBe(r.domainMatcher === undefined);
      // xray ANDs the fields of a rule.
      expect([r.domain, r.ip, r.port, r.network].filter((v) => v !== undefined)).toHaveLength(1);
    }
    expect(new Set(obj.rules.map((r) => r.__id__)).size).toBe(obj.rules.length);
  });

  it('orders block, direct, proxy, the preset, then everything into the tunnel', () => {
    const { obj } = decoded();
    expect(obj.rules.map((r) => [r.outboundTag, r.domain ? 'domain' : r.ip ? 'ip' : 'network'])).toEqual([
      ['block', 'domain'],
      ['direct', 'domain'],
      ['proxy', 'domain'],
      ['direct', 'domain'],
      ['direct', 'ip'],
      ['proxy', 'network'],
    ]);
    expect(obj.rules[0]!.domain).toEqual(['domain:ads.example.net']);
    expect(obj.rules[2]!.domain).toEqual(['full:ipv4.icanhazip.com', 'keyword:openai']);
    expect(obj.rules[4]!.ip).toEqual(['geoip:private', 'geoip:ru']);
    expect(obj.rules[5]!.network).toBe('tcp,udp');
  });

  it('puts the zones first and leaves out what they and earlier entries already catch', () => {
    const { obj } = decoded();
    const region = obj.rules[3]!.domain!;
    expect(region.slice(0, 4)).toEqual(['domain:ru', 'domain:su', 'domain:xn--p1ai', 'domain:moscow']);
    expect(region.filter((d) => d === 'domain:ru')).toHaveLength(1);
    expect(region.some((d) => d.endsWith('.ru'))).toBe(false);
    // The rest in file order.
    expect(region.slice(4, 6)).toEqual(['domain:service-number-0.example.com', 'domain:service-number-1.example.com']);
  });

  it('drops a name under a domain already taken, not one under a later rule of another action', () => {
    const preset: ResolvedPreset = {
      kind: 'custom',
      id: 'p1',
      name: 'own',
      dnsRules: [],
      rules: [
        { match: ['geosite:one'], action: 'block', note: '' },
        { match: ['zone.example', 'geosite:two'], action: 'direct', note: '' },
      ],
    };
    const { obj } = decoded({
      lists: { block: [], direct: ['taken.example'], proxy: [] },
      preset,
      categories: {
        key: 'k',
        domains: {
          one: ['domain:a.zone.example', 'domain:b.taken.example'],
          two: ['domain:c.zone.example', 'full:zone.example', 'domain:d.example'],
        },
      },
    });
    expect(obj.rules.filter((r) => r.domain).map((r) => r.domain)).toEqual([
      ['domain:taken.example'],
      ['domain:a.zone.example'],
      ['domain:zone.example', 'domain:d.example'],
    ]);
  });

  it('writes the chosen direct tag', () => {
    for (const directTag of ['freedom', 'direct'] as const) {
      const { obj } = decoded({ directTag });
      expect(new Set(obj.rules.map((r) => r.outboundTag))).toEqual(new Set(['block', 'proxy', directTag]));
    }
  });

  it('gives the same ids and bytes after the memo is gone, and says once that it is new', () => {
    const first = buildV2raytunRouting(input());
    expect(first.fresh).toBe(true);
    expect(buildV2raytunRouting(input()).fresh).toBe(false);
    resetV2raytunRoutingMemo();
    const again = buildV2raytunRouting(input());
    expect(again.header).toBe(first.header);
  });

  it('writes an own preset as it is: ports apart, geoip by name, geosite written out', () => {
    const preset: ResolvedPreset = {
      kind: 'custom',
      id: 'p1',
      name: 'own',
      dnsRules: [],
      rules: [
        { match: ['mine.example', 'full:a.example', '10.0.0.0/8', 'geoip:de', 'port:25', 'port:1000-2000'], action: 'direct', note: 'Office' },
        { match: ['geosite:mine', 'geosite:absent'], action: 'proxy', note: '' },
      ],
    };
    expect(geositeTagsOf(null, preset)).toEqual(['mine', 'absent']);
    const built = buildV2raytunRouting(input({ lists: null, preset, categories: { key: 'k', domains: { mine: ['domain:from-set.example'] } } }));
    expect(built.skipped).toEqual(['geosite:absent']);
    const obj = JSON.parse(Buffer.from(built.header!, 'base64').toString('utf8')) as Routing;
    const unnamed = new Set(['__id__', 'domainMatcher', 'type']);
    expect(obj.rules.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !unnamed.has(k))))).toEqual([
      { outboundTag: 'direct', domain: ['domain:mine.example', 'full:a.example'], __name__: 'Office domains' },
      { outboundTag: 'direct', ip: ['10.0.0.0/8', 'geoip:de'], __name__: 'Office addresses' },
      { outboundTag: 'direct', port: '25,1000-2000', __name__: 'Office ports' },
      { outboundTag: 'proxy', domain: ['domain:from-set.example'], __name__: 'Proxy domains' },
      { outboundTag: 'proxy', network: 'tcp,udp', __name__: 'Everything else' },
    ]);
  });

  it('is AsIs when no rule is on addresses', () => {
    expect(decoded({ preset: { kind: 'builtin', id: 'proxy-all' } }).obj.domainStrategy).toBe('AsIs');
  });

  it('without geo data names the region zones, and leaves out links nobody resolved', () => {
    const built = buildV2raytunRouting(input({ lists: { block: [], direct: ['ext:mine:list', 'geosite:x'], proxy: [] }, categories: null }));
    expect(built.skipped).toEqual(['ext:mine:list', 'geosite:x', 'geosite:category-ru', 'geosite:category-gov-ru']);
    const obj = JSON.parse(Buffer.from(built.header!, 'base64').toString('utf8')) as Routing;
    expect(domainsOf(obj)).toContain('domain:ru');
    expect(domainsOf(obj)).toContain('domain:xn--p1ai');
    const cn = decoded({ lists: null, preset: { kind: 'builtin', id: 'cn-split' }, categories: null }).obj;
    expect(domainsOf(cn)).toContain('domain:cn');
    expect(cn.rules.find((r) => r.ip)!.ip).toEqual(['geoip:private', 'geoip:cn']);
  });

  it('has no header when the operator lists alone do not fit', () => {
    const long = Array.from({ length: 500 }, (_, i) => `very-long-operator-domain-name-${i}.example.com`);
    const built = buildV2raytunRouting(input({ lists: { block: [], direct: long, proxy: [] } }));
    expect(built.header).toBeNull();
    expect(built).toMatchObject({ limit: 12288, fresh: true });
    expect((built as { bytes: number }).bytes).toBeGreaterThan(12288);
  });

  it('counts bytes, not characters, and escapes', () => {
    const odd = Array.from({ length: 2000 }, (_, i) => `keyword:кириллица "${i}"\\`);
    const { header, obj } = decoded({
      lists: null,
      categories: { key: 'k2', domains: { 'category-ru': odd, 'category-gov-ru': [] } },
    });
    expect(header.length).toBeLessThanOrEqual(ROUTING_HEADER_MAX);
    expect(header.length).toBeGreaterThan(ROUTING_HEADER_MAX - 120);
    expect(obj.rules[0]!.domain![0]).toBe(odd[0]);
  });
});

// The object as `routing` of a config, with the outbounds it names.
const BINS = [process.env.XRAY_BIN, process.env.XRAY_NEXT_BIN].filter((b): b is string => !!b);

// The rules name geoip:ru and geoip:private: the .dat files come from
// XRAY_LOCATION_ASSET, from beside the binary, or from beside the other one.
const ASSETS = [process.env.XRAY_LOCATION_ASSET, ...BINS.map((b) => dirname(b))].find(
  (d): d is string => !!d && existsSync(join(d, 'geoip.dat')),
);

describe.skipIf(!ASSETS)('xray takes the object as its routing', () => {
  const own: ResolvedPreset = {
    kind: 'custom',
    id: 'p1',
    name: 'own',
    dnsRules: [],
    rules: [{ match: ['keyword:x', 'regexp:^y$', '1.2.3.4', 'geoip:cn', 'port:25'], action: 'block', note: '' }],
  };
  it.each(BINS)('%s', (bin) => {
    for (const over of [{ directTag: 'direct' }, { directTag: 'freedom' }, { preset: own }] as const) {
      const { obj } = decoded(over);
      const directTag = 'directTag' in over ? over.directTag : 'direct';
      const dir = mkdtempSync(join(tmpdir(), 'iceslab-v2raytun-'));
      const file = join(dir, 'config.json');
      writeFileSync(
        file,
        JSON.stringify({
          inbounds: [{ listen: '127.0.0.1', port: 10808, protocol: 'socks' }],
          outbounds: [
            { tag: 'proxy', protocol: 'freedom' },
            { tag: directTag, protocol: 'freedom' },
            { tag: 'block', protocol: 'blackhole' },
          ],
          routing: obj,
        }),
      );
      try {
        const run = spawnSync(bin, ['run', '-test', '-c', file], {
          encoding: 'utf8',
          env: { ...process.env, XRAY_LOCATION_ASSET: ASSETS },
        });
        expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
