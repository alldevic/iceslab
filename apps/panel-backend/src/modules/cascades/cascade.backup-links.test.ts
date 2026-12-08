import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { backupLinkPort } from '@iceslab/shared';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';
import { getChainForNode } from './cascade.service.js';
import { CHAIN_PROBE_URL } from './chain.config.js';
import { chainClashSecret, CHAIN_CLASH_API_PORT } from './chain.ports.js';
import { chainSecretFor } from '../nodes/chain-secret.js';
import { portOwnersOnNode } from '../nodes/node-ports.js';

/**
 * 23.3: a step of a cascade has a primary link and 0..3 backup links. Saved
 * through the API, rendered into the chain of both ends, and every config
 * asked of the real sing-box. Without a backup nothing about a cascade changes
 * (the golden files and the prod-shape tests of 23.1 are the proof of that;
 * here: no group, no clash_api, one test of it staying unchanged).
 */
const SINGBOX_BIN =
  process.env.SINGBOX_BIN ??
  ['/usr/local/bin/sing-box', '/usr/bin/sing-box'].find((p) => existsSync(p)) ??
  '';

let app: FastifyInstance;
let token: string;
let seq = 0;
const auth = () => ({ authorization: `Bearer ${token}` });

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

async function makeNode(name: string): Promise<string> {
  seq += 1;
  const res = await app.inject({
    method: 'POST',
    url: '/api/nodes',
    headers: auth(),
    payload: { name, address: `bk-${seq}.test`, protocol: 'xray' },
  });
  expect(res.statusCode, res.body).toBe(201);
  // 24.4: a backup link needs an agent that reports the failover feature on both ends.
  const id = JSON.parse(res.body).id as string;
  await prisma.node.update({ where: { id }, data: { agentFeatures: ['chain-failover-2'] } });
  return id;
}

interface Dto {
  id: string;
  positions: { position: number; backupLinks: { linkProtocol: string; linkParams: unknown; port: number }[] | null }[];
  directions: { id: string; backupLinks: { linkProtocol: string; port: number }[] | null }[];
}

type Backup = { linkProtocol: string; linkParams?: { congestion?: string } };

async function create(
  entries: string[],
  exits: string[],
  opts: { link?: string; backups?: Backup[]; directionBackups?: Backup[] | null } = {},
): Promise<Dto> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/cascades',
    headers: auth(),
    payload: {
      name: 'ru-nl',
      enabled: true,
      positions: [
        {
          position: 0,
          nodeIds: entries,
          entryProtocol: 'xray',
          linkProtocol: opts.link ?? 'vless',
          ...(opts.backups ? { backupLinks: opts.backups } : {}),
        },
      ],
      directions: [
        {
          countryCode: 'NL',
          nodeIds: exits,
          ...(opts.directionBackups !== undefined ? { backupLinks: opts.directionBackups } : {}),
        },
      ],
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return JSON.parse(res.body) as Dto;
}

type Ep = Record<string, unknown> & { type: string; tag: string };
type Cfg = {
  inbounds: Ep[];
  outbounds: (Ep & { outbounds?: string[]; tolerance?: number; interrupt_exist_connections?: boolean; default?: string })[];
  route: { rules: Record<string, unknown>[]; final?: string };
  experimental?: { clash_api: { external_controller: string; secret: string } };
};

async function chainOf(nodeId: string): Promise<Cfg> {
  const chain = await getChainForNode(nodeId);
  expect(chain).not.toBeNull();
  return chain!.config as unknown as Cfg;
}

/** The real engine's verdict on a rendered config. */
function check(config: unknown): void {
  const dir = mkdtempSync(join(tmpdir(), 'iceslab-backup-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(config, null, 2));
  try {
    execFileSync(SINGBOX_BIN, ['check', '-c', file], { encoding: 'utf8' });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`sing-box check refused the config: ${e.stdout ?? ''}${e.stderr ?? ''}`, { cause: err });
  }
}

describe('backup links of a step (23.3)', () => {
  it('vless primary + hy2 backup: tags, listeners, group, clash_api; both ends pass sing-box check', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    const c = await create([a], [z], { backups: [{ linkProtocol: 'hy2' }] });

    // The API answers the list with the port derived from rank and step.
    expect(c.positions[0]!.backupLinks).toEqual([
      { linkProtocol: 'hy2', linkParams: null, port: backupLinkPort(1, 0) },
    ]);
    expect(backupLinkPort(1, 0)).toBe(24010);

    const entry = await chainOf(a);
    // Primary under its pool name, the backup beside it, one group that is out-d<tag>.
    expect(entry.outbounds.map((o) => o.tag)).toEqual(['out-d1-0', 'out-d1-0-b1', 'out-d1', 'direct']);
    const group = entry.outbounds.find((o) => o.tag === 'out-d1')!;
    // 23.8: a selector by rank, the primary first and the default.
    expect(group.type).toBe('selector');
    expect(group.outbounds).toEqual(['out-d1-0', 'out-d1-0-b1']);
    expect(group.default).toBe('out-d1-0');
    expect(group.interrupt_exist_connections).toBe(true);
    // No `direct` among the members: a failed-over group would leave from here.
    expect(group.outbounds).not.toContain('direct');
    // The rules still name only out-d<tag>.
    expect(entry.route.rules.filter((r) => r.action === 'route').map((r) => r.outbound)).toEqual(['out-d1']);
    expect(entry.outbounds.find((o) => o.tag === 'out-d1-0-b1')!.server_port).toBe(24010);
    expect(entry.experimental!.clash_api).toEqual({
      external_controller: `127.0.0.1:${CHAIN_CLASH_API_PORT}`,
      secret: chainClashSecret(await chainSecretFor(a)),
    });

    const exit = await chainOf(z);
    expect(exit.inbounds.map((i) => i.tag)).toEqual(['link-in', 'link-in-b1']);
    expect(exit.inbounds[1]!.type).toBe('hysteria2');
    expect(exit.inbounds[1]!.listen_port).toBe(24010);
    // The receiver draws no group and no clash_api.
    expect(exit.experimental).toBeUndefined();

    check(entry);
    check(exit);
    // 23.8: the agent's instructions travel in the block, only here.
    const block = (await getChainForNode(a))!;
    expect(block.failover).toEqual({ returnAfterSec: 180, probeUrl: CHAIN_PROBE_URL, probeIntervalSec: 60, probeTimeoutMs: 5000 });
    expect((await getChainForNode(z))!.failover).toBeUndefined();
    // Stable: a second read of the node renders the same bytes.
    expect(JSON.stringify(await chainOf(a))).toBe(JSON.stringify(entry));
  });

  it('the failover block follows the settings linkReturnAfter and chainProbeInterval (23.8)', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    await create([a], [z], { backups: [{ linkProtocol: 'hy2' }] });
    await prisma.appSetting.create({ data: { key: 'linkReturnAfter', value: 300 } });
    await prisma.appSetting.create({ data: { key: 'chainProbeInterval', value: '30s' } });
    expect((await getChainForNode(a))!.failover).toEqual({
      returnAfterSec: 300,
      probeUrl: CHAIN_PROBE_URL,
      probeIntervalSec: 30,
      probeTimeoutMs: 5000,
    });
  });

  it('hy2 primary + vless backup (REALITY on its own listener); both ends pass sing-box check', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    await create([a], [z], { link: 'hy2', backups: [{ linkProtocol: 'vless' }] });
    const entry = await chainOf(a);
    const exit = await chainOf(z);
    expect(exit.inbounds.map((i) => i.tag)).toEqual(['link-in', 'link-in-b1']);
    expect(exit.inbounds[0]!.type).toBe('hysteria2');
    expect(exit.inbounds[1]!.type).toBe('vless');
    expect(entry.outbounds.find((o) => o.tag === 'out-d1-0-b1')!.type).toBe('vless');
    check(entry);
    check(exit);
  });

  it('a pool of two exits x a backup: a selector over a urltest per rank', async () => {
    const [a, z1, z2] = [await makeNode('ru-01'), await makeNode('nl-01'), await makeNode('nl-02')];
    await create([a], [z1, z2], { backups: [{ linkProtocol: 'tuic', linkParams: { congestion: 'cubic' } }] });
    const entry = await chainOf(a);
    // 23.8: the selector holds one member per rank, a urltest of the pool's legs each.
    const group = entry.outbounds.find((o) => o.tag === 'out-d1')!;
    expect(group.type).toBe('selector');
    expect(group.outbounds).toEqual(['out-d1-r0', 'out-d1-r1']);
    expect(group.default).toBe('out-d1-r0');
    const rank = (t: string) => entry.outbounds.find((o) => o.tag === t)!;
    expect(rank('out-d1-r0').type).toBe('urltest');
    expect(rank('out-d1-r0').outbounds).toEqual(['out-d1-0', 'out-d1-1']);
    expect(rank('out-d1-r1').outbounds).toEqual(['out-d1-0-b1', 'out-d1-1-b1']);
    expect(rank('out-d1-r0').tolerance).toBe(300);
    expect(entry.outbounds.map((o) => o.tag)).toEqual([
      'out-d1-0', 'out-d1-1', 'out-d1-0-b1', 'out-d1-1-b1', 'out-d1-r0', 'out-d1-r1', 'out-d1', 'direct',
    ]);
    // Each backup dials the node its primary dials.
    const by = (t: string) => entry.outbounds.find((o) => o.tag === t)!;
    expect(by('out-d1-0-b1').server).toBe(by('out-d1-0').server);
    expect(by('out-d1-1-b1').server).toBe(by('out-d1-1').server);
    expect(by('out-d1-0-b1').congestion_control).toBe('cubic');
    check(entry);
    for (const z of [z1, z2]) {
      const exit = await chainOf(z);
      expect(exit.inbounds.map((i) => i.tag)).toEqual(['link-in', 'link-in-b1']);
      check(exit);
    }
  });

  it('a backup into a node with several senders: one listener, one user per sender', async () => {
    const [a1, a2, z] = [await makeNode('ru-01'), await makeNode('ru-02'), await makeNode('nl-01')];
    await create([a1, a2], [z], { backups: [{ linkProtocol: 'hy2' }, { linkProtocol: 'shadowsocks' }] });
    const exit = await chainOf(z);
    expect(exit.inbounds.map((i) => i.tag)).toEqual(['link-in', 'link-in-b1', 'link-in-b2']);
    for (const tag of ['link-in-b1', 'link-in-b2']) {
      const users = (exit.inbounds.find((i) => i.tag === tag)!.users as unknown[]) ?? [];
      expect(users).toHaveLength(2);
    }
    expect(exit.inbounds.find((i) => i.tag === 'link-in-b1')!.listen_port).toBe(24010);
    expect(exit.inbounds.find((i) => i.tag === 'link-in-b2')!.listen_port).toBe(24020);
    check(exit);
    for (const a of [a1, a2]) {
      const entry = await chainOf(a);
      expect(entry.outbounds.map((o) => o.tag)).toEqual(['out-d1-0', 'out-d1-0-b1', 'out-d1-0-b2', 'out-d1', 'direct']);
      check(entry);
    }
  });

  it('a transit: backups into it and out of it; the single way out is named as final', async () => {
    const [a, t, z] = [await makeNode('ru-01'), await makeNode('de-01'), await makeNode('nl-01')];
    const res = await app.inject({
      method: 'POST',
      url: '/api/cascades',
      headers: auth(),
      payload: {
        name: 'three',
        enabled: true,
        positions: [
          { position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'hy2', backupLinks: [{ linkProtocol: 'vless' }] },
          { position: 1, nodeIds: [t], linkProtocol: 'vless', backupLinks: [{ linkProtocol: 'hy2' }] },
        ],
        directions: [{ countryCode: 'NL', nodeIds: [z] }],
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const transit = await chainOf(t);
    expect(transit.inbounds.map((i) => i.tag)).toEqual(['link-in', 'link-in-b1']);
    expect(transit.outbounds.map((o) => o.tag)).toEqual(['out-d1-0', 'out-d1-0-b1', 'out-d1', 'direct']);
    // The hy2 primary in carries no per-direction user: the group is the default.
    expect(transit.route.final).toBe('out-d1');
    expect(transit.experimental).toBeDefined();
    // Steps 0 and 1 hold their own ports.
    expect(transit.inbounds[1]!.listen_port).toBe(24010);
    expect((await chainOf(z)).inbounds.find((i) => i.tag === 'link-in-b1')!.listen_port).toBe(24011);
    for (const n of [a, t, z]) check(await chainOf(n));
  });

  it('without a backup: no group, no clash_api, no extra listener', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    const c = await create([a], [z]);
    expect(c.positions[0]!.backupLinks).toBeNull();
    const entry = await chainOf(a);
    expect(entry.outbounds.map((o) => o.tag)).toEqual(['out-d1', 'direct']);
    expect((await getChainForNode(a))!.failover).toBeUndefined();
    expect(entry.experimental).toBeUndefined();
    expect((await chainOf(z)).inbounds.map((i) => i.tag)).toEqual(['link-in']);
    expect(await prisma.cascadeBackupLink.count()).toBe(0);
  });

  it('a save keeps the backup rows and credentials, and a save without the field keeps the list', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    const c = await create([a], [z], { backups: [{ linkProtocol: 'hy2' }] });
    const before = await prisma.cascadeBackupLink.findMany();
    expect(before).toHaveLength(1);
    const put = await app.inject({
      method: 'PUT',
      url: `/api/cascades/${c.id}`,
      headers: auth(),
      // No backupLinks key anywhere: what is stored stays.
      payload: {
        positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless' }],
        directions: [{ id: c.directions[0]!.id, countryCode: 'NL', nodeIds: [z] }],
      },
    });
    expect(put.statusCode, put.body).toBe(200);
    const after = await prisma.cascadeBackupLink.findMany();
    expect(after).toEqual(before);
    expect(JSON.parse(put.body).positions[0].backupLinks).toHaveLength(1);

    // Removing it (null on a position) drops the rows and the group.
    const off = await app.inject({
      method: 'PUT',
      url: `/api/cascades/${c.id}`,
      headers: auth(),
      payload: {
        positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless', backupLinks: null }],
        directions: [{ id: c.directions[0]!.id, countryCode: 'NL', nodeIds: [z] }],
      },
    });
    expect(off.statusCode, off.body).toBe(200);
    expect(await prisma.cascadeBackupLink.count()).toBe(0);
    expect((await chainOf(a)).outbounds.map((o) => o.tag)).toEqual(['out-d1', 'direct']);
  });

  it('a direction takes the last position\'s backups unless it names its own', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    const c = await create([a], [z], { backups: [{ linkProtocol: 'hy2' }], directionBackups: [] });
    // `[]` on the direction: none for it, whatever the position says.
    expect(await prisma.cascadeBackupLink.count()).toBe(0);
    expect(c.directions[0]!.backupLinks).toEqual([]);
  });

  it('the firewall of the receiving node opens the backup port to the sender', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    await create([a], [z], { backups: [{ linkProtocol: 'hy2' }] });
    const chain = await getChainForNode(z);
    const ports = (chain!.linkIngress ?? []).map((l) => [l.port, l.transports]);
    expect(ports).toEqual([
      [24000, ['tcp']],
      [24010, ['udp']],
    ]);
  });

  it('the node\'s port answer names the cascade that holds a backup port', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    await create([a], [z], { backups: [{ linkProtocol: 'hy2' }] });
    expect(await portOwnersOnNode(z, [24010])).toEqual([
      { kind: 'cascade', name: 'ru-nl', port: 24010, transport: 'udp' },
    ]);
  });

  it('refuses a backup of a blind cell into a transit with several directions (A-102)', async () => {
    const [a, t, z1, z2] = [await makeNode('a'), await makeNode('t'), await makeNode('z1'), await makeNode('z2')];
    const res = await app.inject({
      method: 'POST',
      url: '/api/cascades',
      headers: auth(),
      payload: {
        name: 'blind',
        enabled: true,
        positions: [
          { position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless', backupLinks: [{ linkProtocol: 'hy2' }] },
          { position: 1, nodeIds: [t], linkProtocol: 'vless' },
        ],
        directions: [
          { countryCode: 'NL', nodeIds: [z1] },
          { countryCode: 'DE', nodeIds: [z2] },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toContain('backup');
  });

  it('the port check: a profile on the backup port refuses the cascade, and a bound cascade refuses the profile', async () => {
    const xray = {
      security: 'reality',
      realityDest: 'www.microsoft.com:443',
      realityServerNames: ['www.microsoft.com'],
      realityPrivateKey: 'k'.repeat(43),
      realityPublicKey: 'p'.repeat(43),
      realityShortIds: ['0123abcd'],
      network: 'raw',
    };
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    const mk = async (name: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: auth(), payload: { name, protocol: 'xray', config: xray } });
      expect(res.statusCode, res.body).toBe(201);
      return JSON.parse(res.body).id as string;
    };
    const bind = (profileId: string, nodeId: string, port: number) =>
      app.inject({ method: 'POST', url: '/api/bindings', headers: auth(), payload: { profileId, nodeId, port } });
    // A tcp profile on the backup's tcp port (a vless backup) is the conflict.
    expect((await bind(await mk('p1'), z, 24010)).statusCode).toBe(201);
    const refused = await app.inject({
      method: 'POST',
      url: '/api/cascades',
      headers: auth(),
      payload: {
        name: 'x',
        enabled: true,
        positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'hy2', backupLinks: [{ linkProtocol: 'vless' }] }],
        directions: [{ countryCode: 'NL', nodeIds: [z] }],
      },
    });
    expect(refused.statusCode, refused.body).toBe(409);
    // The sender holds the clash_api port: a profile on 25001/tcp there refuses it as well.
    expect((await bind(await mk('p2'), a, CHAIN_CLASH_API_PORT)).statusCode).toBe(201);
    const refused2 = await app.inject({
      method: 'POST',
      url: '/api/cascades',
      headers: auth(),
      payload: {
        name: 'y',
        enabled: true,
        positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless', backupLinks: [{ linkProtocol: 'hy2' }] }],
        directions: [{ countryCode: 'NL', nodeIds: [z] }],
      },
    });
    expect(refused2.statusCode, refused2.body).toBe(409);
  });

  it('refuses a fourth backup and a backup with an unknown knob', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    for (const backups of [
      [{ linkProtocol: 'hy2' }, { linkProtocol: 'hy2' }, { linkProtocol: 'vless' }, { linkProtocol: 'tuic' }],
      [{ linkProtocol: 'hy2', linkParams: { underlay: 'awg' } }],
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/cascades',
        headers: auth(),
        payload: {
          name: 'x',
          enabled: true,
          positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless', backupLinks: backups }],
          directions: [{ countryCode: 'NL', nodeIds: [z] }],
        },
      });
      expect(res.statusCode, res.body).toBe(400);
    }
  });
});
