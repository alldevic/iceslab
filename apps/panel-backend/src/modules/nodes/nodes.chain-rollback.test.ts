import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ChainRollback, HealthcheckResponse, StoredChainStatus } from '@iceslab/shared';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';
import { stubNodeRoster } from '../../../tests/helpers/node-roster.js';
import { eventBus } from '../../lib/infra/event-bus.js';
import { notifyTelegramAsync } from '../../lib/notify/telegram-notify.js';
import { registerCascadeEventHandlers } from '../cascades/cascade.events.js';
import { applyInboundsForNode, inboundSyncQueue } from '../inbounds/inbounds.queue.js';
import { chainHashOf } from '../cascades/chain-restart.js';
import { getChainForNode } from '../cascades/cascade.service.js';
import { NodeRequestError, NodeTransport } from './nodes.transport.js';
import { pollNodeStatuses } from './nodes.cron.js';
import { chainChangedByPoll, recordPushedRollback, storeChainStatus } from './chain-rollback.js';
import { getLogger } from '../../lib/infra/logger.js';
import { Prisma } from '../../generated/prisma/client.js';

// 28.2: a test makes the record of a pushed rollback fail; every other test gets the real one.
const failRecord = vi.hoisted(() => ({ on: false }));
vi.mock('./chain-rollback.js', async (orig) => {
  const real = await orig<typeof import('./chain-rollback.js')>();
  return {
    ...real,
    recordPushedRollback: (...a: Parameters<typeof real.recordPushedRollback>) =>
      failRecord.on ? Promise.reject(new Error('record failed')) : real.recordPushedRollback(...a),
  };
});

vi.mock('../../lib/notify/telegram-notify.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/notify/telegram-notify.js')>()),
  notifyTelegramAsync: vi.fn(),
}));

/**
 * 25.3: an agent that refused a chain block (500 ADAPTER_FAILED, chainRefused) and put the previous one back.
 * The panel does not record the refused block as sent, keeps the rollback on the node (from the push answer
 * and from /healthz), and says it once.
 */
let app: FastifyInstance;
let token: string;
const auth = () => ({ authorization: `Bearer ${token}` });
const events: { nodeId: string; reason: string; at: string; cascades: { name: string }[] }[] = [];
eventBus.on('cascade.chain-rolled-back', (e) => {
  events.push(e);
});
const settle = () => new Promise((r) => setTimeout(r, 150));

beforeEach(async () => {
  app = await buildApp();
  await cleanDatabase();
  token = await registerAndLogin(app);
  events.length = 0;
  vi.mocked(notifyTelegramAsync).mockClear();
  registerCascadeEventHandlers();
  vi.spyOn(NodeTransport.prototype, 'listAssets').mockRejectedValue(new NodeRequestError('404', 404, null));
  stubNodeRoster();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});
afterAll(async () => {
  await inboundSyncQueue.close();
  await prisma.$disconnect();
  await closeRedis();
});

async function makeNode(name: string, seq: number): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/nodes', headers: auth(), payload: { name, address: `rb-${seq}.test`, protocol: 'xray' } });
  expect(res.statusCode, res.body).toBe(201);
  return JSON.parse(res.body).id as string;
}

async function setup() {
  const [a, z] = [await makeNode('ru-01', 1), await makeNode('nl-01', 2)];
  await prisma.node.updateMany({ data: { agentFeatures: ['chain-failover-2'] } });
  const res = await app.inject({
    method: 'POST',
    url: '/api/cascades',
    headers: auth(),
    payload: {
      name: 'ru-nl',
      enabled: true,
      positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless' }],
      directions: [{ countryCode: 'NL', nodeIds: [z] }],
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return { a, z, c: JSON.parse(res.body) as { id: string; directions: { id: string }[] } };
}

const hashes = async (id: string) =>
  prisma.node.findUniqueOrThrow({ where: { id }, select: { chainSentHash: true, chainSentRestartHash: true, chainSentAt: true, chainStatus: true } });

const refusal = (extra: Record<string, unknown>) =>
  new NodeRequestError('Node returned 500: core rejected the config', 500, { error: 'ADAPTER_FAILED', message: 'core rejected the config', ...extra } as never);

function pushWith(outcome: 'ok' | NodeRequestError) {
  vi.spyOn(NodeTransport.prototype, 'applyInbounds').mockImplementation(async () => {
    if (outcome !== 'ok') throw outcome;
    return { ok: true, applied: 0, skipped: 0 };
  });
}

/** The cascade is changed (a backup link is added), so the chain block that is drawn now differs from the first. */
async function changeChain(c: { id: string; directions: { id: string }[] }, a: string, z: string) {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/cascades/${c.id}`,
    headers: auth(),
    payload: {
      positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless', backupLinks: [{ linkProtocol: 'hy2' }] }],
      directions: [{ id: c.directions[0]!.id, countryCode: 'NL', nodeIds: [z] }],
    },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const rolled: ChainRollback = { reason: 'chain did not start in 45s: bind: address already in use', at: '2026-12-08T10:00:00Z' };

describe('a chain block the agent refused (25.3)', () => {
  it('does not record its hashes as sent, keeps the rollback on the node, says it once', async () => {
    const { a, z, c } = await setup();
    pushWith('ok');
    await applyInboundsForNode(a);
    const first = await hashes(a);
    expect(first.chainSentHash).toBe(chainHashOf(await getChainForNode(a)));
    await prisma.node.update({ where: { id: a }, data: { chainStatus: { running: true, version: '1.13' } } });

    await changeChain(c, a, z);
    expect(chainHashOf(await getChainForNode(a))).not.toBe(first.chainSentHash);
    pushWith(refusal({ chainRefused: true, chainRolledBack: rolled }));
    await expect(applyInboundsForNode(a)).rejects.toThrow();

    const after = await hashes(a);
    // What runs is the first block: its hashes stay, so the next forecast is made against it.
    expect(after.chainSentHash).toBe(first.chainSentHash);
    expect(after.chainSentRestartHash).toBe(first.chainSentRestartHash);
    expect((after.chainStatus as StoredChainStatus).rolledBack).toEqual(rolled);
    await settle();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ nodeId: a, reason: rolled.reason, at: rolled.at, cascades: [{ name: 'ru-nl' }] });
    expect(vi.mocked(notifyTelegramAsync).mock.calls.filter((x) => String(x[0]).includes('did not come up'))).toHaveLength(1);

    // The retry meets the same refusal: the same rollback is not announced again.
    await expect(applyInboundsForNode(a)).rejects.toThrow();
    await settle();
    expect(events).toHaveLength(1);
  });

  it('an agent without chainRefused: the hashes are recorded as before', async () => {
    const { a, z, c } = await setup();
    pushWith('ok');
    await applyInboundsForNode(a);
    await changeChain(c, a, z);
    pushWith(refusal({}));
    await expect(applyInboundsForNode(a)).rejects.toThrow();
    expect((await hashes(a)).chainSentHash).toBe(chainHashOf(await getChainForNode(a)));
    await settle();
    expect(events).toHaveLength(0);
  });

  it('the poll of /healthz stores and announces a rollback the push answer did not carry, once', async () => {
    const n = await prisma.node.create({
      data: { name: 'polled', address: `rb-${randomBytes(3).toString('hex')}.example.com:1337`, heartbeatSecret: randomBytes(32), status: 'online', chainSentAt: new Date() },
    });
    vi.spyOn(NodeTransport.prototype, 'presentedCert').mockRejectedValue(new Error('no handshake in tests'));
    let answer: ChainRollback | undefined = rolled;
    vi.spyOn(NodeTransport.prototype, 'healthcheck').mockImplementation(
      async () => ({ status: 'ok', cores: [], chain: { running: true, version: '1.13.14', reservedPorts: [], ...(answer ? { rolledBack: answer } : {}) } }) as HealthcheckResponse,
    );
    await pollNodeStatuses();
    await settle();
    expect(((await hashes(n.id)).chainStatus as StoredChainStatus).rolledBack).toEqual(rolled);
    expect(events).toHaveLength(1);
    await pollNodeStatuses();
    await settle();
    expect(events).toHaveLength(1);
    // A second, later rollback is a new fact.
    answer = { reason: 'again', at: '2026-12-08T11:00:00Z' };
    await pollNodeStatuses();
    await settle();
    expect(events.map((e) => e.at)).toEqual([rolled.at, '2026-12-08T11:00:00Z']);
    // 26.3: an answer without it is no news while nothing was pushed (a restarted agent reads its refusals lazily);
    // once a block is pushed and comes up (the hash on the node moves) the row drops it.
    answer = undefined;
    await pollNodeStatuses();
    await settle();
    expect(((await hashes(n.id)).chainStatus as StoredChainStatus).rolledBack?.at).toBe('2026-12-08T11:00:00Z');
    await prisma.node.update({ where: { id: n.id }, data: { chainSentHash: 'f'.repeat(64) } });
    await pollNodeStatuses();
    await settle();
    expect(((await hashes(n.id)).chainStatus as StoredChainStatus).rolledBack).toBeUndefined();
  });

  /** A polled node (no cascade): the agent's /healthz answer is what the test sets. */
  async function polledNode() {
    const n = await prisma.node.create({
      data: { name: 'polled', address: `rb-${randomBytes(3).toString('hex')}.example.com:1337`, heartbeatSecret: randomBytes(32), status: 'online', chainSentAt: new Date(), chainSentHash: 'a'.repeat(64) },
    });
    vi.spyOn(NodeTransport.prototype, 'presentedCert').mockRejectedValue(new Error('no handshake in tests'));
    const answer: { rolledBack?: ChainRollback } = {};
    vi.spyOn(NodeTransport.prototype, 'healthcheck').mockImplementation(
      async () => ({ status: 'ok', cores: [], chain: { running: true, version: '1.13.14', reservedPorts: [], ...(answer.rolledBack ? { rolledBack: answer.rolledBack } : {}) } }) as HealthcheckResponse,
    );
    return { n, answer };
  }

  it('26.3: a rollback, an agent restart (a poll without it, then with it again), a poll and a push: one message, the card keeps it', async () => {
    const { n, answer } = await polledNode();
    answer.rolledBack = rolled;
    await pollNodeStatuses();
    await settle();
    expect(events).toHaveLength(1);
    // The agent restarted: its answer has no rollback for a while.
    delete answer.rolledBack;
    await pollNodeStatuses();
    await settle();
    expect(((await hashes(n.id)).chainStatus as StoredChainStatus).rolledBack).toEqual(rolled);
    // ...and then it reads chain.refused and says it again, with the same `at`.
    answer.rolledBack = rolled;
    await pollNodeStatuses();
    await settle();
    // The retry push meets the same refusal.
    await recordPushedRollback({ id: n.id, name: 'polled' }, rolled);
    await settle();
    expect(events).toHaveLength(1);
    expect(((await hashes(n.id)).chainStatus as StoredChainStatus).rolledBack).toEqual(rolled);
  });

  it('26.3: a poll and a push that carry the same rollback at the same time say it once', async () => {
    const { n, answer } = await polledNode();
    answer.rolledBack = rolled;
    await Promise.all([
      pollNodeStatuses(),
      recordPushedRollback({ id: n.id, name: 'polled' }, rolled),
      recordPushedRollback({ id: n.id, name: 'polled' }, rolled),
    ]);
    await settle();
    expect(events).toHaveLength(1);
    expect(((await hashes(n.id)).chainStatus as StoredChainStatus).rolledBack).toEqual(rolled);
  });

  it('26.3: a push answer for a node with no stored block is kept (a block is made), and the poll after it says nothing more', async () => {
    const { n, answer } = await polledNode();
    await prisma.node.update({ where: { id: n.id }, data: { chainStatus: Prisma.DbNull } });
    await recordPushedRollback({ id: n.id, name: 'polled' }, rolled);
    await settle();
    expect(((await hashes(n.id)).chainStatus as StoredChainStatus).rolledBack).toEqual(rolled);
    expect(events).toHaveLength(1);
    answer.rolledBack = rolled;
    await pollNodeStatuses();
    await settle();
    expect(events).toHaveLength(1);
  });

  it('26.3: a rollback stored by 25.x (no key on the row) is not said again', async () => {
    const { n, answer } = await polledNode();
    await prisma.node.update({ where: { id: n.id }, data: { chainStatus: { running: true, reservedPorts: [], rolledBack: rolled } } });
    answer.rolledBack = rolled;
    await pollNodeStatuses();
    await settle();
    expect(events).toHaveLength(0);
  });

  const card = async (id: string) => (await hashes(id)).chainStatus as StoredChainStatus;
  const live = { running: true, reservedPorts: [] } as StoredChainStatus;

  it('27.2: a sight of the same rollback after the block moved on keeps its hash and key: one message, and the next answer drops the card', async () => {
    const { n, answer } = await polledNode();
    answer.rolledBack = rolled;
    await pollNodeStatuses();
    await settle();
    expect(events).toHaveLength(1);
    expect((await card(n.id)).rolledBackSentHash).toBe('a'.repeat(64));
    // A new block is pushed and comes up (the hash moves); a poll that read the agent before that still says the old rollback.
    await prisma.node.update({ where: { id: n.id }, data: { chainSentHash: 'b'.repeat(64) } });
    await storeChainStatus({ id: n.id, name: 'polled' }, { ...live, rolledBack: rolled });
    await settle();
    expect(events).toHaveLength(1);
    expect((await card(n.id)).rolledBackSentHash).toBe('a'.repeat(64));
    // The next answer (no rollback) finds the hash moved: the card is clear.
    delete answer.rolledBack;
    await pollNodeStatuses();
    await settle();
    expect((await card(n.id)).rolledBack).toBeUndefined();
    expect(events).toHaveLength(1);
  });

  it('27.2: a push answer after a poll, with the hash moved in between, is not a second message and does not stick the card', async () => {
    const { n } = await polledNode();
    await storeChainStatus({ id: n.id, name: 'polled' }, { ...live, rolledBack: rolled });
    await prisma.node.update({ where: { id: n.id }, data: { chainSentHash: 'c'.repeat(64) } });
    await recordPushedRollback({ id: n.id, name: 'polled' }, rolled);
    await settle();
    expect(events).toHaveLength(1);
    await storeChainStatus({ id: n.id, name: 'polled' }, { ...live });
    expect((await card(n.id)).rolledBack).toBeUndefined();
  });

  it('27.2: chain: null between two answers with the same rollback keeps the row and says nothing twice', async () => {
    const { n } = await polledNode();
    await storeChainStatus({ id: n.id, name: 'polled' }, { ...live, rolledBack: rolled });
    await storeChainStatus({ id: n.id, name: 'polled' }, null);
    expect((await card(n.id)).rolledBack).toEqual(rolled);
    await storeChainStatus({ id: n.id, name: 'polled' }, { ...live, rolledBack: rolled });
    await settle();
    expect(events).toHaveLength(1);
  });

  it('27.2: chain-retry agent: no rolledBack and no refused = rollback cleared at once; with refused it stays; an older agent keeps the 26.3 rule', async () => {
    const { n } = await polledNode();
    const me = { id: n.id, name: 'polled' };
    await storeChainStatus(me, { ...live, rolledBack: rolled });
    // Older agent (chain-rollback-2 only): silence is no news while the hash is the same.
    await storeChainStatus(me, { ...live }, undefined, ['chain-rollback-2']);
    expect((await card(n.id)).rolledBack).toEqual(rolled);
    // chain-retry agent that still lists a refusal: the fact stands.
    await storeChainStatus(me, { ...live, refused: [{ key: 'k', at: rolled.at, reason: 'x' }] }, undefined, ['chain-rollback-2', 'chain-retry']);
    expect((await card(n.id)).rolledBack).toEqual(rolled);
    // chain-retry agent, nothing said: gone, on this poll (the hash did not move).
    await storeChainStatus(me, { ...live }, undefined, ['chain-rollback-2', 'chain-retry']);
    expect((await card(n.id)).rolledBack).toBeUndefined();
    expect((await card(n.id)).rollbackAnnounced).toBeDefined();
    expect(events).toHaveLength(1);
    // The same `at` again is not new; a later one is.
    await storeChainStatus(me, { ...live, rolledBack: rolled }, undefined, ['chain-retry']);
    await storeChainStatus(me, { ...live, rolledBack: { reason: 'again', at: '2026-12-09T12:00:00Z' } }, undefined, ['chain-retry']);
    await settle();
    expect(events.map((e) => e.at)).toEqual([rolled.at, '2026-12-09T12:00:00Z']);
  });

  it('27.2: an answer that differs from the row only in key order is not written', async () => {
    const { n } = await polledNode();
    await prisma.node.update({ where: { id: n.id }, data: { chainStatus: { running: true, version: '1.13.14', reservedPorts: [], rolledBack: rolled, rolledBackSentHash: 'a'.repeat(64), rollbackAnnounced: `${'a'.repeat(64)}|${rolled.at}` } } });
    const before = await prisma.$queryRaw<{ x: string }[]>`SELECT xmin::text AS x FROM nodes WHERE id = ${n.id}::uuid`;
    // jsonb hands the row back with other key order than the agent's answer and than ours.
    await storeChainStatus({ id: n.id, name: 'polled' }, { reservedPorts: [], version: '1.13.14', running: true, rolledBack: { at: rolled.at, reason: rolled.reason } } as StoredChainStatus);
    const after = await prisma.$queryRaw<{ x: string }[]>`SELECT xmin::text AS x FROM nodes WHERE id = ${n.id}::uuid`;
    expect(after[0]!.x).toBe(before[0]!.x);
  });

  it('27.2: a failed write of chain_status is logged as a warning with the node, the poll goes on', async () => {
    const { n, answer } = await polledNode();
    answer.rolledBack = rolled;
    const lines: string[] = [];
    const log = getLogger();
    const spy = vi.spyOn(log, 'warn').mockImplementation(((...a: unknown[]) => void lines.push(JSON.stringify(a[0]))) as never);
    const tx = vi.spyOn(prisma, '$transaction').mockRejectedValue(new Error('write failed'));
    await expect(pollNodeStatuses()).resolves.not.toThrow();
    tx.mockRestore();
    spy.mockRestore();
    expect(lines.some((l) => l.includes('node.chain.status-write-failed') && l.includes(n.id))).toBe(true);
  });
  it('28.2: chain: null from a chain-retry agent clears the row (no chain on the node); from an older agent with the same rollback hash it stays', async () => {
    const { n } = await polledNode();
    const me = { id: n.id, name: 'polled' };
    await storeChainStatus(me, { ...live, rolledBack: rolled });
    await storeChainStatus(me, null, undefined, ['chain-rollback-2']);
    expect((await card(n.id)).rolledBack).toEqual(rolled);
    await storeChainStatus(me, null, undefined, ['chain-rollback-2', 'chain-retry']);
    expect((await hashes(n.id)).chainStatus).toBeNull();
  });

  it('28.2: a poll that brings nothing new does not open a transaction for a node with a rollback on the card; a real change does', async () => {
    const { n, answer } = await polledNode();
    answer.rolledBack = rolled;
    await pollNodeStatuses();
    await settle();
    const stored = await card(n.id);
    expect(stored.rolledBackSentHash).toBe('a'.repeat(64));
    expect(stored.rollbackAnnounced).toBeDefined();
    const before = await prisma.$queryRaw<{ x: string }[]>`SELECT xmin::text AS x FROM nodes WHERE id = ${n.id}::uuid`;
    const tx = vi.spyOn(prisma, '$transaction');
    // The same answer, and the answer of an agent that forgot the rollback on a restart (no chain-retry): no news.
    await pollNodeStatuses();
    delete answer.rolledBack;
    await pollNodeStatuses();
    expect(tx).not.toHaveBeenCalled();
    const after = await prisma.$queryRaw<{ x: string }[]>`SELECT xmin::text AS x FROM nodes WHERE id = ${n.id}::uuid`;
    expect(after[0]!.x).toBe(before[0]!.x);
    expect(await card(n.id)).toEqual(stored);
    // A later rollback is news, and so is the rollback going once a block comes up.
    answer.rolledBack = { reason: 'again', at: '2026-12-08T11:00:00Z' };
    await pollNodeStatuses();
    expect(tx).toHaveBeenCalledTimes(1);
    expect((await card(n.id)).rolledBack?.at).toBe('2026-12-08T11:00:00Z');
    await prisma.node.update({ where: { id: n.id }, data: { chainSentHash: 'b'.repeat(64) } });
    delete answer.rolledBack;
    await pollNodeStatuses();
    expect(tx).toHaveBeenCalledTimes(2);
    expect((await card(n.id)).rolledBack).toBeUndefined();
  });

  it('28.2: chainChangedByPoll counts a changed refusal list or running, and a rollback gone for a chain-retry agent', () => {
    const base = { running: true, reservedPorts: [], rolledBack: rolled, rolledBackSentHash: 'a', rollbackAnnounced: 'k' } as StoredChainStatus;
    const same = { running: true, reservedPorts: [], rolledBack: rolled } as StoredChainStatus;
    const now = Date.now();
    expect(chainChangedByPoll(base, same, 'a', [], now)).toBe(false);
    expect(chainChangedByPoll(base, { running: true, reservedPorts: [] }, 'a', [], now)).toBe(false);
    expect(chainChangedByPoll(base, null, 'a', [], now)).toBe(false);
    expect(chainChangedByPoll(base, { ...same, running: false }, 'a', [], now)).toBe(true);
    expect(chainChangedByPoll(base, { ...same, refused: [{ key: 'k', at: rolled.at, reason: 'x' }] }, 'a', [], now)).toBe(true);
    expect(chainChangedByPoll(base, { running: true, reservedPorts: [] }, 'a', ['chain-retry'], now)).toBe(true);
    expect(chainChangedByPoll(base, null, 'a', ['chain-retry'], now)).toBe(true);
    expect(chainChangedByPoll(base, { running: true, reservedPorts: [] }, 'b', [], now)).toBe(true);
  });

  it('28.2: a failed record of the pushed rollback is logged with the node, and the push goes on', async () => {
    const { a, z, c } = await setup();
    pushWith('ok');
    await applyInboundsForNode(a);
    await changeChain(c, a, z);
    pushWith(refusal({ chainRefused: true, chainRolledBack: rolled }));
    const lines: string[] = [];
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(((...a: unknown[]) => void lines.push(JSON.stringify(a[0]))) as never);
    failRecord.on = true;
    // The job still fails with the agent's refusal, not with the failed record.
    await expect(applyInboundsForNode(a)).rejects.toMatchObject({ body: { error: 'ADAPTER_FAILED' } });
    failRecord.on = false;
    warn.mockRestore();
    expect(lines.some((l) => l.includes('node.chain.rollback-record-failed') && l.includes(a))).toBe(true);
  });
});
