import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';
import { stubNodeRoster } from '../../../tests/helpers/node-roster.js';
import { NodeTransport, NodeRequestError } from '../nodes/nodes.transport.js';
import { applyInboundsForNode, inboundSyncQueue } from '../inbounds/inbounds.queue.js';
import { getChainForNode } from './cascade.service.js';
import { chainRestartHashOf, chainHashOf } from './chain-restart.js';
import { UpdateSettingsSchema } from '../settings/settings.schemas.js';

/**
 * 24.3: the probe settings: bounds and the link between the interval and the
 * return time, the chain block they draw, the push a save sends at once, and
 * the forecast for an agent that applies `failover` in place.
 */
let app: FastifyInstance;
let token: string;
let seq = 0;
const auth = () => ({ authorization: `Bearer ${token}` });

beforeEach(async () => {
  app = await buildApp();
  await cleanDatabase();
  token = await registerAndLogin(app);
  seq = 0;
  vi.spyOn(NodeTransport.prototype, 'listAssets').mockRejectedValue(new NodeRequestError('404', 404, null));
  vi.spyOn(NodeTransport.prototype, 'applyInbounds').mockResolvedValue({ ok: true, applied: 0, skipped: 0 } as never);
  vi.spyOn(inboundSyncQueue, 'add').mockResolvedValue({} as never);
  stubNodeRoster();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});
afterAll(async () => {
  await prisma.$disconnect();
  await closeRedis();
});

async function makeNode(name: string): Promise<string> {
  seq += 1;
  const res = await app.inject({ method: 'POST', url: '/api/nodes', headers: auth(), payload: { name, address: `ps-${seq}.test`, protocol: 'xray' } });
  expect(res.statusCode, res.body).toBe(201);
  return JSON.parse(res.body).id as string;
}

const body = (a: string, z: string, backup: boolean) => ({
  positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless', ...(backup ? { backupLinks: [{ linkProtocol: 'hy2' }] } : {}) }],
  directions: [{ countryCode: 'NL', nodeIds: [z] }],
});

async function setup(backup = true): Promise<{ a: string; z: string; lone: string }> {
  const [a, z, lone] = [await makeNode('ru-01'), await makeNode('nl-01'), await makeNode('lone')];
  // 24.4: a backup is saved only on agents that report the feature; the tests below start from agents that do not.
  await featureOn([a, z]);
  const res = await app.inject({ method: 'POST', url: '/api/cascades', headers: auth(), payload: { name: 'ru-nl', enabled: true, ...body(a, z, backup) } });
  expect(res.statusCode, res.body).toBe(201);
  await prisma.node.updateMany({ where: { id: { in: [a, z] } }, data: { agentFeatures: [] } });
  for (const id of [a, z, lone]) await applyInboundsForNode(id);
  return { a, z, lone };
}
const save = (payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: '/api/settings', headers: auth(), payload });
const revisions = async () => new Map((await prisma.node.findMany({ select: { name: true, desiredRevision: true } })).map((n) => [n.name, n.desiredRevision]));
const featureOn = (ids: string[]) => prisma.node.updateMany({ where: { id: { in: ids } }, data: { agentFeatures: ['chain-failover-2'] } });

describe('probe setting bounds (24.3)', () => {
  const ok = (v: Record<string, unknown>) => UpdateSettingsSchema.safeParse(v).success;
  it('the interval is 5s..1h; the new keys have their ranges and null', () => {
    for (const v of ['5s', '30s', '1m', '60m', '1h']) expect(ok({ chainProbeInterval: v }), v).toBe(true);
    for (const v of ['4s', '1s', '2h', '61m', '3601s', '9999h']) expect(ok({ chainProbeInterval: v }), v).toBe(false);
    for (const [k, lo, hi] of [['linkReturnProbes', 1, 20], ['linkReturnBackoffMax', 1, 16], ['chainRollbackSec', 5, 120]] as const) {
      expect(ok({ [k]: lo }), k).toBe(true);
      expect(ok({ [k]: hi }), k).toBe(true);
      expect(ok({ [k]: null }), k).toBe(true);
      expect(ok({ [k]: lo - 1 }), k).toBe(false);
      expect(ok({ [k]: hi + 1 }), k).toBe(false);
      expect(ok({ [k]: 1.5 }), k).toBe(false);
    }
  });

  it('the return time is at least twice the interval, whichever of the two is saved last', async () => {
    // Defaults: 60 s and 180 s. A longer interval first: refused against the stored return time.
    let res = await save({ chainProbeInterval: '5m' });
    expect(res.statusCode, res.body).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'LINK_RETURN_TOO_SHORT', minReturnAfterSec: 600, field: 'chainProbeInterval' });
    expect(await prisma.appSetting.count({ where: { key: 'chainProbeInterval' } })).toBe(0);
    // A return time under twice the default interval.
    res = await save({ linkReturnAfter: 100 });
    expect(res.statusCode, res.body).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'LINK_RETURN_TOO_SHORT', minReturnAfterSec: 120, field: 'linkReturnAfter' });
    // Return time first, then the interval.
    expect((await save({ linkReturnAfter: 600 })).statusCode).toBe(200);
    expect((await save({ chainProbeInterval: '5m' })).statusCode).toBe(200);
    // The other order, now against the stored 5m: the return time must follow.
    expect((await save({ linkReturnAfter: 599 })).statusCode).toBe(400);
    // Both in one request count together; a null is the default again.
    expect((await save({ chainProbeInterval: '10s', linkReturnAfter: 20 })).statusCode).toBe(200);
    expect((await save({ chainProbeInterval: null, linkReturnAfter: 120 })).statusCode).toBe(200);
    expect((await save({ linkReturnAfter: null, chainProbeInterval: '1m' })).statusCode).toBe(200);
    expect((await save({ linkReturnAfter: 119 })).statusCode).toBe(400);
    // Neither key sent: nothing is checked.
    expect((await save({ brandName: 'x' })).statusCode).toBe(200);
  });
});

describe('the chain block (24.3)', () => {
  it('nothing set: the block has no new key; set: returnProbes/returnBackoffMax only with a backup, rollbackSec always', async () => {
    const { a, z } = await setup(true);
    const plain = await setup2();
    const before = JSON.stringify(await getChainForNode(a));
    expect(before).not.toMatch(/returnProbes|returnBackoffMax|rollbackSec/);
    expect(JSON.stringify(await getChainForNode(plain.a))).not.toMatch(/returnProbes|returnBackoffMax|rollbackSec/);
    expect((await save({ linkReturnProbes: 5, linkReturnBackoffMax: 8, chainRollbackSec: 30 })).statusCode).toBe(200);
    const withBackup = (await getChainForNode(a)) as { failover?: Record<string, unknown>; rollbackSec?: number };
    expect(withBackup.failover).toMatchObject({ returnProbes: 5, returnBackoffMax: 8 });
    expect(withBackup.rollbackSec).toBe(30);
    const none = (await getChainForNode(plain.a)) as { failover?: unknown; rollbackSec?: number };
    expect(none.failover).toBeUndefined();
    expect(none.rollbackSec).toBe(30);
    // Cleared: the block is the one of before, byte for byte.
    expect((await save({ linkReturnProbes: null, linkReturnBackoffMax: null, chainRollbackSec: null })).statusCode).toBe(200);
    expect(JSON.stringify(await getChainForNode(a))).toBe(before);
    expect(z).toBeTruthy();
  });

  async function setup2(): Promise<{ a: string }> {
    const [a, z] = [await makeNode('ru-02'), await makeNode('nl-02')];
    const res = await app.inject({ method: 'POST', url: '/api/cascades', headers: auth(), payload: { name: 'plain', enabled: true, ...body(a, z, false) } });
    expect(res.statusCode, res.body).toBe(201);
    return { a };
  }

  it('the restart hash leaves out failover and rollbackSec; the whole hash does not', () => {
    const base = { engine: 'singbox', config: { x: 1 }, socks: [] };
    const full = { ...base, failover: { returnAfterSec: 180 }, rollbackSec: 15 };
    expect(chainRestartHashOf(full)).toBe(chainRestartHashOf(base));
    expect(chainHashOf(full)).not.toBe(chainHashOf(base));
    expect(chainRestartHashOf({ ...base, config: { x: 2 } })).not.toBe(chainRestartHashOf(base));
  });
});

describe('the save sends the block at once (24.3)', () => {
  it('a confirmed save queues the node the forecast names, and only it', async () => {
    const { a, z } = await setup(true);
    const was = await revisions();
    const asked = await save({ confirmChainRestart: false, linkReturnProbes: 6 });
    expect(asked.statusCode, asked.body).toBe(409);
    expect(JSON.parse(asked.body).nodes.map((n: { name: string }) => n.name).sort()).toEqual(['ru-01']);
    expect(await revisions()).toEqual(was);
    const ok = await save({ confirmChainRestart: true, linkReturnProbes: 6 });
    expect(ok.statusCode, ok.body).toBe(200);
    const now = await revisions();
    expect(now.get('ru-01')).toBeGreaterThan(was.get('ru-01')!);
    // Only the entry draws `failover`; the exit and the node without a chain are not pushed.
    expect(now.get('nl-01')).toBe(was.get('nl-01'));
    expect(now.get('lone')).toBe(was.get('lone'));
    // An old caller (flag absent) gets the push too; the same value again, or an unrelated key, none.
    const mid = await revisions();
    expect((await save({ linkReturnProbes: 7 })).statusCode).toBe(200);
    expect((await revisions()).get('ru-01')).toBeGreaterThan(mid.get('ru-01')!);
    const last = await revisions();
    expect((await save({ linkReturnProbes: 7, brandName: 'y' })).statusCode).toBe(200);
    expect(await revisions()).toEqual(last);
    expect(a && z).toBeTruthy();
  });

  it('a node without a chain block is not pushed', async () => {
    await setup(true);
    const was = await revisions();
    expect((await save({ confirmChainRestart: false, chainProbeInterval: '30s', linkReturnAfter: 60 })).statusCode).toBe(409);
    expect((await save({ confirmChainRestart: true, chainProbeInterval: '30s', linkReturnAfter: 60 })).statusCode).toBe(200);
    const now = await revisions();
    expect(now.get('lone')).toBe(was.get('lone'));
    expect(now.get('ru-01')).toBeGreaterThan(was.get('ru-01')!);
  });
});

describe('the forecast for chain-failover-2 (24.3)', () => {
  it('only linkReturnAfter changed: no 409 on a node that reports the feature, 409 on one that does not; the block still goes out', async () => {
    const { a, z } = await setup(true);
    // Agents without the feature: as before.
    let res = await save({ confirmChainRestart: false, linkReturnAfter: 400 });
    expect(res.statusCode, res.body).toBe(409);
    expect(await prisma.appSetting.count({ where: { key: 'linkReturnAfter' } })).toBe(0);

    await featureOn([a, z]);
    const was = await revisions();
    res = await save({ confirmChainRestart: false, linkReturnAfter: 400 });
    expect(res.statusCode, res.body).toBe(200);
    expect((await revisions()).get('ru-01')).toBeGreaterThan(was.get('ru-01')!);
    // Seconds-to-roll-back and the return counters are in place too.
    expect((await save({ confirmChainRestart: false, chainRollbackSec: 40, linkReturnProbes: 4, linkReturnBackoffMax: 2 })).statusCode).toBe(200);
  });

  it('a node that has the failover block and lacks the feature is the one the 409 names', async () => {
    // Only the entry draws `failover` (the exit receives the links), so the feature of the exit changes nothing.
    const { a, z } = await setup(true);
    await featureOn([z]);
    const res = await save({ confirmChainRestart: false, linkReturnAfter: 400 });
    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body).nodes.map((n: { id: string }) => n.id)).toEqual([a]);
  });

  it('a stored block without the restart hash (a push from before) is judged by the whole block', async () => {
    const { a, z } = await setup(true);
    await featureOn([a, z]);
    await prisma.node.updateMany({ where: { id: { in: [a, z] } }, data: { chainSentRestartHash: null } });
    const res = await save({ confirmChainRestart: false, linkReturnAfter: 400 });
    expect(res.statusCode, res.body).toBe(409);
  });
});
