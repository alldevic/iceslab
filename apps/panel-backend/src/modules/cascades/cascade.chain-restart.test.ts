import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';
import { stubNodeRoster } from '../../../tests/helpers/node-roster.js';
import { NodeTransport, NodeRequestError } from '../nodes/nodes.transport.js';
import { applyInboundsForNode } from '../inbounds/inbounds.queue.js';
import { getChainForNode } from './cascade.service.js';
import { chainHashOf } from './chain-restart.js';

/**
 * 23.5: a save that would restart a chain is refused with 409
 * CHAIN_RESTART_REQUIRED until the operator confirms; a save that changes no
 * chain goes through without a question. What a node holds is the fingerprint
 * the push stamped (nodes.chain_sent_hash).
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
  const res = await app.inject({
    method: 'POST',
    url: '/api/nodes',
    headers: auth(),
    payload: { name, address: `cr-${seq}.test`, protocol: 'xray' },
  });
  expect(res.statusCode, res.body).toBe(201);
  // 24.4: a backup link needs an agent that reports the failover feature on both ends.
  const id = JSON.parse(res.body).id as string;
  await prisma.node.update({ where: { id }, data: { agentFeatures: ['chain-failover-2'] } });
  return id;
}

interface Dto {
  id: string;
  directions: { id: string }[];
}

const body = (a: string, z: string, dirId: string | undefined, extra: Record<string, unknown> = {}, posExtra: Record<string, unknown> = {}) => ({
  positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless', ...posExtra }],
  directions: [{ ...(dirId ? { id: dirId } : {}), countryCode: 'NL', nodeIds: [z] }],
  ...extra,
});

async function setup(): Promise<{ a: string; z: string; c: Dto }> {
  const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
  const res = await app.inject({ method: 'POST', url: '/api/cascades', headers: auth(), payload: { name: 'ru-nl', enabled: true, ...body(a, z, undefined) } });
  expect(res.statusCode, res.body).toBe(201);
  return { a, z, c: JSON.parse(res.body) as Dto };
}

const sent: Record<string, unknown>[] = [];
async function pushBoth(...ids: string[]): Promise<void> {
  vi.spyOn(NodeTransport.prototype, 'applyInbounds').mockImplementation(async function (req) {
    sent.push(req as never);
    return { ok: true, applied: 0, skipped: 0 };
  });
  for (const id of ids) await applyInboundsForNode(id);
}
// The screen's way: asks (false) unless it carries the consent (true).
const put = (id: string, payload: Record<string, unknown>) => putRaw(id, { confirmChainRestart: false, ...payload });
// An old API client: the flag is absent.
const putRaw = (id: string, payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: `/api/cascades/${id}`, headers: auth(), payload: payload as never });
const hashOf = async (id: string) => (await prisma.node.findUniqueOrThrow({ where: { id }, select: { chainSentHash: true } })).chainSentHash;

describe('chain restart warning (23.5)', () => {
  it('the push stamps the fingerprint of the block it sent, and none for a node without a chain', async () => {
    const { a, z } = await setup();
    const lone = await makeNode('lone');
    sent.length = 0;
    await pushBoth(a, z, lone);
    for (const id of [a, z]) expect(await hashOf(id)).toBe(chainHashOf(await getChainForNode(id)));
    expect(await hashOf(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashOf(lone)).toBeNull();
  });

  it('a save that changes nothing answers 200 with no question (stored fingerprint and none)', async () => {
    const { a, z, c } = await setup();
    // No fingerprint yet: compared with a render of the current state.
    let res = await put(c.id, body(a, z, c.directions[0]!.id));
    expect(res.statusCode, res.body).toBe(200);
    await pushBoth(a, z);
    res = await put(c.id, body(a, z, c.directions[0]!.id));
    expect(res.statusCode, res.body).toBe(200);
    res = await put(c.id, { name: 'ru-nl-renamed' });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('adding a backup link answers 409 naming both ends, writes nothing and pushes nothing; confirmed it saves and pushes', async () => {
    const { a, z, c } = await setup();
    await pushBoth(a, z);
    const before = { links: await prisma.cascadeLink.findMany(), backups: await prisma.cascadeBackupLink.count() };
    const withBackup = body(a, z, c.directions[0]!.id, {}, { backupLinks: [{ linkProtocol: 'hy2' }] });

    const refused = await put(c.id, withBackup);
    expect(refused.statusCode, refused.body).toBe(409);
    const r = JSON.parse(refused.body);
    expect(r.error).toBe('CHAIN_RESTART_REQUIRED');
    expect(r.nodes.map((n: { name: string }) => n.name).sort()).toEqual(['nl-01', 'ru-01']);
    expect(r.nodes[0].id).toBeTruthy();
    expect(r.estimatedDropSeconds).toBeGreaterThan(0);
    // Rolled back: no rows, and the chain drawn now is the one that was sent.
    expect(await prisma.cascadeBackupLink.count()).toBe(before.backups);
    expect(await prisma.cascadeLink.findMany()).toEqual(before.links);
    expect(chainHashOf(await getChainForNode(a))).toBe(await hashOf(a));

    const ok = await put(c.id, { ...withBackup, confirmChainRestart: true });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await prisma.cascadeBackupLink.count()).toBe(1);
    // The chain differs now, and the next push stamps the new fingerprint.
    expect(chainHashOf(await getChainForNode(a))).not.toBe(await hashOf(a));
    await pushBoth(a, z);
    expect(await hashOf(a)).toBe(chainHashOf(await getChainForNode(a)));
    // Saving it again, as it is, asks nothing.
    const again = await put(c.id, body(a, z, c.directions[0]!.id, {}, { backupLinks: [{ linkProtocol: 'hy2' }] }));
    expect(again.statusCode, again.body).toBe(200);
  });

  it('the flag absent: a chain-changing save goes through as before; false asks; true saves', async () => {
    const { a, z, c } = await setup();
    await pushBoth(a, z);
    const change = body(a, z, c.directions[0]!.id, {}, { backupLinks: [{ linkProtocol: 'hy2' }] });
    expect((await putRaw(c.id, { ...change, enabled: false })).statusCode).toBe(200);
    expect((await put(c.id, { ...change, enabled: true })).statusCode).toBe(409);
    expect((await put(c.id, { ...change, enabled: true, confirmChainRestart: true })).statusCode).toBe(200);
  });

  it('a change of the link protocol, with no fingerprint stored, asks too (render of the current state)', async () => {
    const { a, z, c } = await setup();
    const res = await put(c.id, body(a, z, c.directions[0]!.id, {}, { linkProtocol: 'hy2' }));
    expect(res.statusCode, res.body).toBe(409);
    expect(JSON.parse(res.body).nodes).toHaveLength(2);
  });

  it('settings: linkReturnAfter on a cascade with a backup link asks; unchanged or a node without a chain does not', async () => {
    const { a, z, c } = await setup();
    const setRaw = (payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: '/api/settings', headers: auth(), payload });
    const withBackup = body(a, z, c.directions[0]!.id, { confirmChainRestart: true }, { backupLinks: [{ linkProtocol: 'hy2' }] });
    expect((await put(c.id, withBackup)).statusCode).toBe(200);
    // 24.4: saved on agents that report the feature; the 24.3 forecast below is the one for agents that do not.
    await prisma.node.updateMany({ data: { agentFeatures: [] } });
    await pushBoth(a, z);
    await pushBoth(a, z);
    const set = (payload: Record<string, unknown>) => setRaw({ confirmChainRestart: false, ...payload });

    // 23.8: the backup tolerance is read by a pool's rank urltest only; a single
    // primary under the selector has none, so it changes nothing here and asks
    // nothing. linkReturnAfter is in the chain block (`failover`): it asks.
    expect((await set({ chainBackupTolerance: 450 })).statusCode).toBe(200);
    await prisma.appSetting.deleteMany({ where: { key: 'chainBackupTolerance' } });
    const refused = await set({ linkReturnAfter: 450 });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(JSON.parse(refused.body).error).toBe('CHAIN_RESTART_REQUIRED');
    expect(JSON.parse(refused.body).nodes.length).toBeGreaterThan(0);
    expect(await prisma.appSetting.count({ where: { key: 'linkReturnAfter' } })).toBe(0);

    const ok = await set({ linkReturnAfter: 450, confirmChainRestart: true });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await prisma.appSetting.count({ where: { key: 'confirmChainRestart' } })).toBe(0);
    // The same value again is no change.
    expect((await set({ linkReturnAfter: 450 })).statusCode).toBe(200);
    // An old client (flag absent) is not asked either.
    expect((await setRaw({ linkReturnAfter: 400 })).statusCode).toBe(200);
    // An unrelated setting never asks.
    expect((await set({ brandName: 'x' })).statusCode).toBe(200);
  });
});
