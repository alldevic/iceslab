import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';
import { WG_TEST_PRIVATE_KEY, WG_TEST_PUBLIC_KEY } from '../../../tests/helpers/wg-keys.js';
import { getChainForNode, awgInterfacesInChain } from './cascade.service.js';
import { nodePolicyInChain } from '../geo-sets/geo-push.js';
import { CHAIN_TPROXY_MARK_BASE, CHAIN_TPROXY_PORT } from './chain.ports.js';
import { entryHandsOverCores, entryProtocolsOf, normalizeEntryProtocols } from './cascade.validation.js';

/**
 * 21.1: a cascade entry serves several protocols at once. The list is stored
 * beside the primary protocol, saved with its gates, handed to the chain one
 * hand-off per core (`userCores`), and the chain it renders is a config the
 * real sing-box loads.
 */
const SINGBOX_BIN =
  process.env.SINGBOX_BIN ?? ['/usr/local/bin/sing-box', '/usr/bin/sing-box'].find((p) => existsSync(p)) ?? '';

let app: FastifyInstance;
let token: string;
let seq = 0;

beforeEach(async () => {
  app = await buildApp();
  await cleanDatabase();
  token = await registerAndLogin(app);
  seq = 0;
});

afterEach(async () => {
  await app.close();
});

afterAll(async () => {
  await prisma.$disconnect();
  await closeRedis();
});

const auth = () => ({ authorization: `Bearer ${token}` });

async function makeNode(name: string): Promise<string> {
  seq += 1;
  const res = await app.inject({
    method: 'POST',
    url: '/api/nodes',
    headers: auth(),
    payload: { name, address: `${name}-${seq}.test`, protocol: 'xray' },
  });
  expect(res.statusCode, res.body).toBe(201);
  return JSON.parse(res.body).id as string;
}

type Cascade = { id: string; positions: { entryProtocol: string | null; entryProtocols: string[] }[] };

function body(entry: string, exit: string, position: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  seq += 1;
  return {
    name: `ru-${seq}`,
    enabled: true,
    positions: [{ position: 0, nodeIds: [entry], linkProtocol: 'vless', ...position }],
    directions: [{ countryCode: 'NL', nodeIds: [exit] }],
    ...extra,
  };
}

async function create(entry: string, exit: string, position: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return app.inject({ method: 'POST', url: '/api/cascades', headers: auth(), payload: body(entry, exit, position, extra) });
}

async function update(id: string, entry: string, position: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const stored = await prisma.cascade.findUniqueOrThrow({
    where: { id },
    select: { name: true, directions: { select: { id: true } } },
  });
  return app.inject({
    method: 'PUT',
    url: `/api/cascades/${id}`,
    headers: auth(),
    payload: {
      name: stored.name,
      positions: [{ position: 0, nodeIds: [entry], linkProtocol: 'vless', ...position }],
      directions: stored.directions.map((d) => ({ id: d.id })),
      ...extra,
    },
  });
}

async function bind(nodeId: string, protocol: string, port: number, opts: { engine?: string; config?: object; awgProtocol?: number } = {}) {
  seq += 1;
  const profile = await prisma.profile.create({
    data: {
      name: `${protocol}-${seq}`,
      protocol,
      config: opts.config ?? {},
      ...(opts.engine ? { engine: opts.engine } : {}),
      ...(opts.awgProtocol ? { awgProtocol: opts.awgProtocol } : {}),
    },
  });
  await prisma.profileNodeBinding.create({
    data: {
      profileId: profile.id,
      nodeId,
      port,
      transport: protocol === 'amneziawg' || protocol === 'wireguard' || protocol === 'tuic' || protocol === 'hysteria' ? 'udp' : 'tcp',
    },
  });
}

async function report(nodeId: string, cores: object[]) {
  await prisma.node.update({
    where: { id: nodeId },
    data: { cores: { observedAt: new Date().toISOString(), cores } as unknown as object },
  });
}

const ALL = ['wireguard', 'shadowtls', 'xray', 'tuic', 'amneziawg', 'hysteria', 'anytls'];

describe('entryProtocols on the API', () => {
  it('saves the list in the canonical order and answers with both fields', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    const res = await create(entry, exit, { entryProtocols: ALL });
    expect(res.statusCode, res.body).toBe(201);
    const c = JSON.parse(res.body) as Cascade;
    expect(c.positions[0]).toMatchObject({
      entryProtocol: 'xray',
      entryProtocols: ['xray', 'hysteria', 'amneziawg', 'tuic', 'anytls', 'shadowtls', 'wireguard'],
    });
    const row = await prisma.cascadePosition.findFirstOrThrow({ where: { cascadeId: c.id, position: 0 } });
    expect(row.entryProtocols).toEqual(['xray', 'hysteria', 'amneziawg', 'tuic', 'anytls', 'shadowtls', 'wireguard']);
    expect(row.entryProtocol).toBe('xray');
    // The legacy hop keeps the primary alone.
    expect((await prisma.cascadeHop.findFirstOrThrow({ where: { cascadeId: c.id, position: 0 } })).entryProtocol).toBe('xray');
  });

  it('takes the singular alone, as every client did, and answers with a list of one', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    const res = await create(entry, exit, { entryProtocol: 'hysteria' });
    expect(res.statusCode, res.body).toBe(201);
    expect((JSON.parse(res.body) as Cascade).positions[0]).toMatchObject({ entryProtocol: 'hysteria', entryProtocols: ['hysteria'] });
  });

  it('accepts both when they agree, and the primary is the first of the list', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    const res = await create(entry, exit, { entryProtocol: 'xray', entryProtocols: ['tuic', 'xray'] });
    expect(res.statusCode, res.body).toBe(201);
    expect((JSON.parse(res.body) as Cascade).positions[0]).toMatchObject({ entryProtocol: 'xray', entryProtocols: ['xray', 'tuic'] });
  });

  it('refuses both when they disagree: 400 ENTRY_PROTOCOLS_CONFLICT', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    const res = await create(entry, exit, { entryProtocol: 'tuic', entryProtocols: ['xray', 'tuic'] });
    expect(res.statusCode, res.body).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({
      error: 'ENTRY_PROTOCOLS_CONFLICT',
      entryProtocol: 'tuic',
      entryProtocols: ['xray', 'tuic'],
    });
    expect(await prisma.cascade.count()).toBe(0);
  });

  it('refuses a repeat, an empty list and more than eight', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    for (const entryProtocols of [['tuic', 'tuic'], [], ['xray', 'hysteria', 'amneziawg', 'tuic', 'anytls', 'shadowtls', 'shadowsocks', 'wireguard', 'xray']]) {
      const res = await create(entry, exit, { entryProtocols });
      expect(res.statusCode, JSON.stringify(entryProtocols)).toBe(400);
    }
  });

  it('refuses a protocol the chain cannot take, by name: ENTRY_NOT_CHAINABLE', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    const res = await create(entry, exit, { entryProtocols: ['xray', 'naive'] });
    expect(res.statusCode, res.body).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'ENTRY_NOT_CHAINABLE', message: expect.stringContaining('naive') });
  });

  it('asks the sing-box gate of each protocol, and not of hysteria', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await bind(entry, 'tuic', 2087, { engine: 'xray' });
    const res = await create(entry, exit, { entryProtocols: ['tuic', 'hysteria'] });
    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'ENTRY_PROTOCOL_NOT_ON_SINGBOX' });
    // Hysteria on any engine is fine.
    await prisma.profileNodeBinding.deleteMany({});
    await prisma.profile.deleteMany({});
    await bind(entry, 'hysteria', 2096, { engine: 'singbox' });
    expect((await create(entry, exit, { entryProtocols: ['hysteria'] })).statusCode).toBe(201);
  });

  it('refuses an entry with a protocol that needs sing-box on a node that reported none: ENTRY_CANNOT_CHAIN', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await report(entry, [{ name: 'xray', engine: 'xray', running: true, installed: true }]);
    const res = await create(entry, exit, { entryProtocols: ['xray', 'tuic'] });
    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'ENTRY_CANNOT_CHAIN' });
  });
});

describe('removing and adding a protocol', () => {
  it('asks for consent to REMOVE a protocol that has users, with the list in details', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await bind(entry, 'tuic', 2087, { engine: 'singbox' });
    await bind(entry, 'anytls', 8444, { engine: 'singbox' });
    const created = JSON.parse((await create(entry, exit, { entryProtocols: ['tuic', 'anytls'] })).body) as Cascade;

    const refused = await update(created.id, entry, { entryProtocols: ['anytls'] });
    expect(refused.statusCode, refused.body).toBe(409);
    const b = JSON.parse(refused.body);
    expect(b).toMatchObject({ error: 'ENTRY_CHANGE_DROPS_USERS', from: 'tuic', to: 'anytls', details: { removed: ['tuic'] } });
    expect(b.conflicts).toHaveLength(1);
    // Nothing was written.
    expect((await prisma.cascadePosition.findFirstOrThrow({ where: { cascadeId: created.id, position: 0 } })).entryProtocols).toEqual(['tuic', 'anytls']);

    const ok = await update(created.id, entry, { entryProtocols: ['anytls'] }, { confirmEntryChange: true });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((JSON.parse(ok.body) as Cascade).positions[0]).toMatchObject({ entryProtocol: 'anytls', entryProtocols: ['anytls'] });
  });

  it('does not ask when the removed protocol has nobody on the entry', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await bind(entry, 'anytls', 8444, { engine: 'singbox' });
    const created = JSON.parse((await create(entry, exit, { entryProtocols: ['tuic', 'anytls'] })).body) as Cascade;
    const res = await update(created.id, entry, { entryProtocols: ['anytls'] });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('does not ask to ADD a protocol, whoever is on it', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await bind(entry, 'tuic', 2087, { engine: 'singbox' });
    await bind(entry, 'anytls', 8444, { engine: 'singbox' });
    const created = JSON.parse((await create(entry, exit, { entryProtocols: ['tuic'] })).body) as Cascade;
    const res = await update(created.id, entry, { entryProtocols: ['tuic', 'anytls'] });
    expect(res.statusCode, res.body).toBe(200);
    expect((JSON.parse(res.body) as Cascade).positions[0]!.entryProtocols).toEqual(['anytls', 'tuic'].sort((a, b) => ['tuic', 'anytls'].indexOf(a) - ['tuic', 'anytls'].indexOf(b)));
  });

  it('asks for consent when a node leaves the entry, for every protocol of the list', async () => {
    const a = await makeNode('ru-a');
    const b = await makeNode('ru-b');
    const exit = await makeNode('nl-exit');
    await bind(b, 'anytls', 8444, { engine: 'singbox' });
    const created = JSON.parse(
      (await create(a, exit, { entryProtocols: ['tuic', 'anytls'], nodeIds: [a, b] })).body,
    ) as Cascade;
    const res = await update(created.id, a, { entryProtocols: ['tuic', 'anytls'] });
    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body).error).toBe('ENTRY_NODES_DROPPED');
  });
});

describe('ENTRY_AGENT_NO_HANDOFF', () => {
  const stale = [
    { name: 'xray', engine: 'xray', running: true, installed: true },
    { name: 'tuic', engine: 'singbox', running: true, installed: true },
  ];

  it('refuses several hand-offs on a node whose report has no chainHandoff', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await report(entry, stale);
    const res = await create(entry, exit, { entryProtocols: ['tuic', 'anytls'] });
    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      error: 'ENTRY_AGENT_NO_HANDOFF',
      nodeNames: ['ru-entry'],
      protocols: ['tuic', 'anytls'],
    });
  });

  it('lets it through when a core reports chainHandoff', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await report(entry, [...stale, { name: 'anytls', engine: 'singbox', running: true, installed: true, chainHandoff: true }]);
    expect((await create(entry, exit, { entryProtocols: ['tuic', 'anytls'] })).statusCode).toBe(201);
  });

  it('is by fact only: no report is not a no', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    expect((await create(entry, exit, { entryProtocols: ['tuic', 'anytls'] })).statusCode).toBe(201);
  });

  it('does not ask of one hand-off, nor of xray beside one', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await report(entry, stale);
    expect((await create(entry, exit, { entryProtocols: ['tuic'] })).statusCode).toBe(201);
    await prisma.cascade.deleteMany({});
    expect((await create(entry, exit, { entryProtocols: ['xray', 'tuic'] })).statusCode).toBe(201);
  });
});

describe('the chain block of an entry with several protocols', () => {
  async function entryWithEverything() {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await bind(entry, 'hysteria', 2097);
    await bind(entry, 'hysteria', 2096, { engine: 'singbox' });
    await bind(entry, 'tuic', 2087, { engine: 'singbox' });
    await bind(entry, 'amneziawg', 1234, {
      config: { serverPrivateKey: WG_TEST_PRIVATE_KEY, serverPublicKey: WG_TEST_PUBLIC_KEY, subnet: '10.66.66.0/24', obfuscation: {} },
    });
    await bind(entry, 'wireguard', 51820, {
      config: { serverPrivateKey: WG_TEST_PRIVATE_KEY, serverPublicKey: WG_TEST_PUBLIC_KEY, subnet: '10.77.77.0/24' },
    });
    const res = await create(entry, exit, { entryProtocols: ALL });
    expect(res.statusCode, res.body).toBe(201);
    return { entry, exit };
  }

  it('hands over one block per core, in the canonical order, and userCore is the first', async () => {
    const { entry } = await entryWithEverything();
    const chain = (await getChainForNode(entry))!;
    const cores = chain.userCores!;
    expect(cores.map((c) => (c.engine === 'singbox' ? `singbox:${c.protocol}` : c.engine))).toEqual([
      'xray',
      'hysteria',
      'singbox:hysteria',
      'amneziawg',
      'singbox:tuic',
      'singbox:anytls',
      'singbox:shadowtls',
      'wireguard',
    ]);
    expect(chain.userCore).toEqual(cores[0]);
    // Beside xray the socks hand-offs arrive as h<o>, not p<o>.
    const socks = cores.filter((c) => 'socks' in c) as { socks: { username: string; port: number } }[];
    expect(new Set(socks.map((c) => c.socks.username))).toEqual(new Set(['h0']));
    // The two interfaces each steer by their own mark, to the one listener.
    expect(cores.find((c) => c.engine === 'amneziawg')).toMatchObject({ tproxy: { port: CHAIN_TPROXY_PORT, mark: CHAIN_TPROXY_MARK_BASE + 1234 } });
    expect(cores.find((c) => c.engine === 'wireguard')).toEqual({
      engine: 'wireguard',
      tproxy: { port: CHAIN_TPROXY_PORT, mark: CHAIN_TPROXY_MARK_BASE + 51820 },
    });
    expect(await awgInterfacesInChain(entry)).toEqual({ one: true, three: false, wg: true });
  });

  it.skipIf(!SINGBOX_BIN)('renders a chain the real sing-box loads', async () => {
    const { entry } = await entryWithEverything();
    const chain = (await getChainForNode(entry))!;
    const dir = mkdtempSync(join(tmpdir(), 'iceslab-entry-protocols-'));
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify(chain.config, null, 2));
    try {
      execFileSync(SINGBOX_BIN, ['check', '-c', file], { encoding: 'utf8' });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      throw new Error(`${e.stdout ?? ''}${e.stderr ?? ''}`, { cause: err });
    }
    const users = ((chain.config.inbounds as { type: string; users?: { username: string }[] }[]).find((i) => i.type === 'socks')!.users ?? []).map((u) => u.username);
    expect(users).toEqual(['p0', 'h0']);
    expect((chain.config.inbounds as { type: string }[]).some((i) => i.type === 'tproxy')).toBe(true);
  });

  it('carries the block of before for one protocol: no userCores, same userCore', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    expect((await create(entry, exit, { entryProtocols: ['tuic'] })).statusCode).toBe(201);
    const chain = (await getChainForNode(entry))!;
    expect(chain.userCores).toBeUndefined();
    expect(chain.userCore).toEqual({
      engine: 'singbox',
      protocol: 'tuic',
      socks: { port: 26000, username: 'p0', password: chain.socksPassword },
    });
  });

  it('hands hysteria on sing-box over beside the native core, as the one protocol', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await bind(entry, 'hysteria', 2096, { engine: 'singbox' });
    expect((await create(entry, exit, { entryProtocols: ['hysteria'] })).statusCode).toBe(201);
    const chain = (await getChainForNode(entry))!;
    const socks = { port: 26000, username: 'p0', password: chain.socksPassword };
    expect(chain.userCore).toEqual({ engine: 'hysteria', socks });
    expect(chain.userCores).toEqual([
      { engine: 'hysteria', socks },
      { engine: 'singbox', protocol: 'hysteria', socks },
    ]);
  });

  it('hands a plain WireGuard entry over by TPROXY with its own mark, IPv4 only without the facts', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await bind(entry, 'wireguard', 51820, {
      config: { serverPrivateKey: WG_TEST_PRIVATE_KEY, serverPublicKey: WG_TEST_PUBLIC_KEY, subnet: '10.77.77.0/24' },
    });
    expect((await create(entry, exit, { entryProtocols: ['wireguard'] })).statusCode).toBe(201);
    const chain = (await getChainForNode(entry))!;
    expect(chain.userCore).toEqual({
      engine: 'wireguard',
      tproxy: { port: CHAIN_TPROXY_PORT, mark: CHAIN_TPROXY_MARK_BASE + 51820 },
    });
    expect(chain.userCores).toBeUndefined();
    const inbounds = chain.config.inbounds as { type: string; tag: string }[];
    expect(inbounds.filter((i) => i.type === 'tproxy').map((i) => i.tag)).toEqual(['in-tproxy']);
  });

  it('gives an entry with no WireGuard binding no hand-off for it', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    expect((await create(entry, exit, { entryProtocols: ['xray', 'wireguard'] })).statusCode).toBe(201);
    const chain = (await getChainForNode(entry))!;
    expect(chain.userCore!.engine).toBe('xray');
    expect(chain.userCores).toBeUndefined();
  });
});

describe('the node policy in the entry chain', () => {
  async function withPolicy(entry: string) {
    const policy = await prisma.nodePolicy.create({
      data: {
        name: 'ru-split',
        rules: {
          create: [
            { position: 0, matchDomain: ['domain:ru.m211.test'], matchIp: [], matchProtocol: [], actionKind: 'direct' },
            { position: 1, matchDomain: ['ads.m211.test'], matchIp: [], matchProtocol: [], actionKind: 'block' },
          ],
        },
      },
    });
    await prisma.node.update({ where: { id: entry }, data: { policyId: policy.id } });
  }
  const rulesOf = (chain: { config: Record<string, unknown> }) => (chain.config.route as { rules: Record<string, unknown>[] }).rules;

  it('draws the rules for every connection of a non-xray entry, one protocol too', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await withPolicy(entry);
    expect((await create(entry, exit, { entryProtocols: ['tuic'] })).statusCode).toBe(201);
    const rules = rulesOf((await getChainForNode(entry))!);
    const direct = rules.find((r) => r.outbound === 'direct')!;
    expect(direct).toMatchObject({ domain: ['ru.m211.test'], action: 'route' });
    expect(direct.auth_user).toBeUndefined();
    expect(direct.inbound).toBeUndefined();
    expect(rules.indexOf(direct)).toBeGreaterThanOrEqual(4);
    expect(rules.find((r) => r.action === 'reject' && Array.isArray(r.domain_suffix))).toMatchObject({ domain_suffix: ['ads.m211.test'] });
  });

  it('binds them to h<o> and the tproxy listener when xray is among the protocols', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await bind(entry, 'wireguard', 51820, {
      config: { serverPrivateKey: WG_TEST_PRIVATE_KEY, serverPublicKey: WG_TEST_PUBLIC_KEY, subnet: '10.77.77.0/24' },
    });
    await withPolicy(entry);
    expect((await create(entry, exit, { entryProtocols: ['xray', 'tuic', 'wireguard'] })).statusCode).toBe(201);
    const rules = rulesOf((await getChainForNode(entry))!);
    const direct = rules.filter((r) => r.outbound === 'direct');
    expect(direct.map((r) => r.auth_user ?? r.inbound)).toEqual([['h0'], ['in-tproxy']]);
  });

  it('lays the rule-sets of the policy out on such an entry, not only on an exit (m21.1 stand, D1)', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    expect((await create(entry, exit, { entryProtocols: ['xray', 'tuic'] })).statusCode).toBe(201);
    expect(await nodePolicyInChain(entry)).toBe(true);
    expect(await nodePolicyInChain(exit)).toBe(true);
  });

  it('does not for an xray-only entry, whose xray carries the policy itself', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    expect((await create(entry, exit, { entryProtocols: ['xray'] })).statusCode).toBe(201);
    expect(await nodePolicyInChain(entry)).toBe(false);
  });

  it('is not drawn for an xray entry: xray draws it there', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await withPolicy(entry);
    expect((await create(entry, exit, { entryProtocols: ['xray'] })).statusCode).toBe(201);
    expect(JSON.stringify(rulesOf((await getChainForNode(entry))!))).not.toContain('ru.m211.test');
  });

  it('is told to the node screen as policyViaChain', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    expect((await create(entry, exit, { entryProtocols: ['xray', 'tuic', 'wireguard'] })).statusCode).toBe(201);
    const res = await app.inject({ method: 'GET', url: `/api/nodes/${entry}`, headers: auth() });
    expect(JSON.parse(res.body).policyViaChain).toEqual(['tuic', 'wireguard']);
    const other = await app.inject({ method: 'GET', url: `/api/nodes/${exit}`, headers: auth() });
    expect(JSON.parse(other.body).policyViaChain).toEqual([]);
  });
});

describe('the node policy in the entry chain: WARP without an account (21.4)', () => {
  /** What xray's side of the same entry does: the save refuses WARP on a node
   *  with it switched off (POLICY_DOES_NOT_FIT_NODE); a push that finds no usable
   *  account (switched off since, or a half account) still sends the rule, which
   *  names a tag the node's xray does not define, and xray sends the connection
   *  the default way. Never a refusal of the push. The chain does the same: the
   *  rule is left out, the rest of the policy is drawn, the push goes through. */
  async function withWarpPolicy(entry: string) {
    const policy = await prisma.nodePolicy.create({
      data: {
        name: 'warp-split',
        rules: {
          create: [
            { position: 0, matchDomain: ['domain:cloudflare.com'], matchIp: [], matchProtocol: [], actionKind: 'warp' },
            { position: 1, matchDomain: ['ads.m214.test'], matchIp: [], matchProtocol: [], actionKind: 'block' },
          ],
        },
      },
    });
    await prisma.node.update({ where: { id: entry }, data: { policyId: policy.id } });
  }
  const rulesOf = (chain: { config: Record<string, unknown> }) => (chain.config.route as { rules: Record<string, unknown>[] }).rules;

  for (const [what, node] of [
    ['switched off', { warpEnabled: false }],
    ['on with no account', { warpEnabled: true }],
    ['on with a half account', { warpEnabled: true, warpAccount: { address: ['172.16.0.2/32'] } }],
  ] as const) {
    it(`leaves the rule out and draws the rest, the push goes through: WARP ${what}`, async () => {
      const entry = await makeNode('ru-entry');
      const exit = await makeNode('nl-exit');
      await withWarpPolicy(entry);
      await prisma.node.update({ where: { id: entry }, data: node });
      expect((await create(entry, exit, { entryProtocols: ['tuic'] })).statusCode).toBe(201);
      const chain = (await getChainForNode(entry))!;
      const rules = rulesOf(chain);
      expect(JSON.stringify(chain.config)).not.toContain('cloudflare.com');
      expect(rules.some((r) => r.outbound === 'warp')).toBe(false);
      expect(rules.find((r) => r.action === 'reject' && Array.isArray(r.domain_suffix))).toMatchObject({ domain_suffix: ['ads.m214.test'] });
      expect((chain.config.endpoints as unknown[] | undefined) ?? []).toEqual([]);
      if (SINGBOX_BIN) {
        const file = join(mkdtempSync(join(tmpdir(), 'iceslab-m214-')), 'config.json');
        writeFileSync(file, JSON.stringify(chain.config, null, 2));
        execFileSync(SINGBOX_BIN, ['check', '-c', file], { encoding: 'utf8' });
      }
    });
  }

  it('draws it with the account the node holds: nothing else changes', async () => {
    const entry = await makeNode('ru-entry');
    const exit = await makeNode('nl-exit');
    await withWarpPolicy(entry);
    await prisma.node.update({
      where: { id: entry },
      data: { warpEnabled: true, warpAccount: { secretKey: WG_TEST_PRIVATE_KEY, address: ['172.16.0.2/32'] } },
    });
    expect((await create(entry, exit, { entryProtocols: ['tuic'] })).statusCode).toBe(201);
    const rules = rulesOf((await getChainForNode(entry))!);
    expect(rules.find((r) => r.outbound === 'warp')).toMatchObject({ domain: ['cloudflare.com'] });
  });
});

describe('the migration and the helpers', () => {
  it('writes entry_protocols from entry_protocol where it is set', async () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const sql = readFileSync(join(dir, '../../../prisma/migrations/20261130100000_cascade_entry_protocols/migration.sql'), 'utf8');
    const update = sql.split(';').map((s) => s.trim()).find((s) => s.toUpperCase().startsWith('UPDATE'))!;
    const c = await prisma.cascade.create({ data: { name: 'old', enabled: false, mode: 'chain' } });
    await prisma.cascadePosition.create({ data: { cascadeId: c.id, position: 0, entryProtocol: 'tuic', linkProtocol: 'vless' } });
    await prisma.cascadePosition.create({ data: { cascadeId: c.id, position: 1, linkProtocol: 'vless' } });
    await prisma.$executeRawUnsafe(update);
    const rows = await prisma.cascadePosition.findMany({ where: { cascadeId: c.id }, orderBy: { position: 'asc' } });
    expect(rows.map((r) => r.entryProtocols)).toEqual([['tuic'], []]);
  });

  it('reads a row the list does not describe through its primary', () => {
    expect(entryProtocolsOf({ entryProtocol: 'tuic', entryProtocols: [] })).toEqual(['tuic']);
    expect(entryProtocolsOf({ entryProtocol: 'hysteria', entryProtocols: ['xray', 'tuic'] })).toEqual(['hysteria']);
    expect(entryProtocolsOf({ entryProtocol: 'xray', entryProtocols: ['tuic', 'xray'] })).toEqual(['xray', 'tuic']);
    expect(entryProtocolsOf({ entryProtocol: null })).toEqual([]);
    expect(entryHandsOverCores(['xray'])).toBe(false);
    expect(entryHandsOverCores(['xray', 'wireguard'])).toBe(true);
    expect(normalizeEntryProtocols({ entryProtocols: ['wireguard', 'xray'] })).toEqual({
      entryProtocols: ['xray', 'wireguard'],
      entryProtocol: 'xray',
    });
  });
});
