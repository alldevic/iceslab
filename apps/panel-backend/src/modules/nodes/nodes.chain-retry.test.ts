import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';
import { stubNodeRoster } from '../../../tests/helpers/node-roster.js';
import { inboundSyncQueue } from '../inbounds/inbounds.queue.js';
import { chainHashesOf } from '../cascades/chain-restart.js';
import { getChainForNode } from '../cascades/cascade.service.js';
import { NodeRequestError, NodeTransport } from './nodes.transport.js';

/** 26.3: "Retry the chain config": POST /api/nodes/:id/chain/retry. */
let app: FastifyInstance;
let token: string;
const auth = () => ({ authorization: `Bearer ${token}` });

beforeEach(async () => {
  app = await buildApp();
  await cleanDatabase();
  token = await registerAndLogin(app);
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

async function node(features: string[], refused: { key: string; at: string; reason: string }[] = []) {
  const res = await app.inject({ method: 'POST', url: '/api/nodes', headers: auth(), payload: { name: 'ru-01', address: 'rt-1.test', protocol: 'xray' } });
  expect(res.statusCode, res.body).toBe(201);
  const id = JSON.parse(res.body).id as string;
  await prisma.node.update({ where: { id }, data: { agentFeatures: features, chainStatus: { running: true, reservedPorts: [], refused } } });
  return id;
}
const desired = async (id: string) => (await prisma.node.findUniqueOrThrow({ where: { id }, select: { desiredRevision: true } })).desiredRevision;
const row = { key: 'abc123', at: '2026-12-09T10:00:00Z', reason: 'bind: address already in use' };

describe('POST /api/nodes/:id/chain/retry (26.3)', () => {
  it('calls the agent with the key and pushes at once', async () => {
    const id = await node(['chain-retry'], [row]);
    const retry = vi.spyOn(NodeTransport.prototype, 'retryChain').mockResolvedValue(undefined);
    const before = await desired(id);
    const res = await app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload: { key: 'abc123', confirmChainRestart: true } });
    expect(res.statusCode, res.body).toBe(200);
    expect(retry).toHaveBeenCalledWith('abc123');
    expect(await desired(id)).toBe(before + 1n);
  });

  it('"all" is the default key', async () => {
    const id = await node(['chain-retry'], [row]);
    const retry = vi.spyOn(NodeTransport.prototype, 'retryChain').mockResolvedValue(undefined);
    const res = await app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload: { confirmChainRestart: true } });
    expect(res.statusCode, res.body).toBe(200);
    expect(retry).toHaveBeenCalledWith('all');
  });

  it('an agent without chain-retry: 409 UPDATE_AGENT, nothing sent, no push', async () => {
    const id = await node(['chain-rollback-2'], [row]);
    const retry = vi.spyOn(NodeTransport.prototype, 'retryChain').mockResolvedValue(undefined);
    const before = await desired(id);
    const res = await app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload: { key: 'all' } });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toBe('UPDATE_AGENT');
    expect(retry).not.toHaveBeenCalled();
    expect(await desired(id)).toBe(before);
  });

  it('a key that is not on the list: 404; the agent failing: 502 and no push', async () => {
    const id = await node(['chain-retry'], [row]);
    const retry = vi.spyOn(NodeTransport.prototype, 'retryChain').mockRejectedValue(new NodeRequestError('boom', 500, null));
    const nokey = await app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload: { key: 'zzz' } });
    expect(nokey.statusCode).toBe(404);
    const before = await desired(id);
    const res = await app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload: { key: 'abc123', confirmChainRestart: true } });
    expect(res.statusCode).toBe(502);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(await desired(id)).toBe(before);
  });
});

describe('27.2: the confirmation and the audit', () => {
  const post = (id: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload });
  const auditRows = () => prisma.adminAuditEvent.findMany({ where: { action: 'node.chain.retry' } });

  it('without confirmChainRestart: 409 CHAIN_RESTART_REQUIRED naming the node and its window; the agent is not called, no push, no audit row', async () => {
    const id = await node(['chain-retry', 'chain-rollback-2'], [row]);
    const retry = vi.spyOn(NodeTransport.prototype, 'retryChain').mockResolvedValue(undefined);
    const before = await desired(id);
    const res = await post(id, { key: 'all' });
    expect(res.statusCode, res.body).toBe(409);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      error: 'CHAIN_RESTART_REQUIRED',
      nodes: [{ id, name: 'ru-01', action: 'restart', rollback: true }],
      rollbackWindowSeconds: 45,
    });
    expect(body.message).toContain('Retrying restarts the chain on ru-01');
    expect(body.message).toContain('within 45 seconds');
    expect(retry).not.toHaveBeenCalled();
    expect(await desired(id)).toBe(before);
    expect(await auditRows()).toHaveLength(0);
  });

  it('the window is the setting chainRollbackSec when it is set', async () => {
    const id = await node(['chain-retry', 'chain-rollback-2'], [row]);
    await prisma.appSetting.upsert({ where: { key: 'chainRollbackSec' }, create: { key: 'chainRollbackSec', value: 90 }, update: { value: 90 } });
    const res = await post(id, {});
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).rollbackWindowSeconds).toBe(90);
    expect(JSON.parse(res.body).message).toContain('within 90 seconds');
  });

  it('confirmed: the retry goes ahead and leaves one audit row (node target, ok); a refusal after it leaves a refused row', async () => {
    const id = await node(['chain-retry'], [row]);
    vi.spyOn(NodeTransport.prototype, 'retryChain').mockResolvedValue(undefined);
    expect((await post(id, { key: 'abc123', confirmChainRestart: true })).statusCode).toBe(200);
    let rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok', targetKind: 'node', targetId: id, targetLabel: 'ru-01' });
    expect((await post(id, { key: 'nope', confirmChainRestart: true })).statusCode).toBe(404);
    rows = await auditRows();
    expect(rows.map((r) => r.outcome).sort()).toEqual(['ok', 'refused']);
  });
});

describe('28.2: the forecast says `none` when the sent block is the running one', () => {
  /** An entry node with a cascade, so a block is drawn for it; the stored fingerprints are what a push stamped. */
  async function drawnNode(over: { stamp?: 'drawn' | 'other' | 'none'; status?: Record<string, unknown> } = {}) {
    const mk = async (name: string, address: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/nodes', headers: auth(), payload: { name, address, protocol: 'xray' } });
      expect(res.statusCode, res.body).toBe(201);
      return JSON.parse(res.body).id as string;
    };
    const [a, z] = [await mk('ru-01', 'rt-1.test'), await mk('nl-01', 'rt-2.test')];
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
    const drawn = chainHashesOf(await getChainForNode(a));
    expect(drawn.chainSentRestartHash).not.toBeNull();
    const stamp = over.stamp === 'other' ? chainHashesOf({ other: 1 }) : over.stamp === 'none' ? { chainSentHash: null, chainSentRestartHash: null } : drawn;
    await prisma.node.update({
      where: { id: a },
      data: { agentFeatures: ['chain-retry', 'chain-rollback-2'], ...stamp, chainStatus: { running: true, reservedPorts: [], refused: [row], ...over.status } },
    });
    return { a, drawn };
  }
  const ask = async (id: string) => {
    const res = await app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload: { key: 'all' } });
    expect(res.statusCode, res.body).toBe(409);
    return JSON.parse(res.body) as { nodes: { action: string }[] };
  };

  it('drawn = sent, running, no rollback of the sent block: none; the question is still asked', async () => {
    const { a } = await drawnNode();
    expect((await ask(a)).nodes[0]!.action).toBe('none');
  });

  it('a rollback of an earlier block (its hash is not the sent one) does not matter: none', async () => {
    const { a } = await drawnNode({ status: { rolledBack: { reason: 'x', at: '2026-12-08T10:00:00Z' }, rolledBackSentHash: 'f'.repeat(64) } });
    expect((await ask(a)).nodes[0]!.action).toBe('none');
  });

  it('the drawn block differs from the sent one: restart', async () => {
    const { a } = await drawnNode({ stamp: 'other' });
    expect((await ask(a)).nodes[0]!.action).toBe('restart');
  });

  it('nothing was sent (no stamp): restart', async () => {
    const { a } = await drawnNode({ stamp: 'none' });
    expect((await ask(a)).nodes[0]!.action).toBe('restart');
  });

  it('the chain is not running: restart', async () => {
    const { a } = await drawnNode({ status: { running: false } });
    expect((await ask(a)).nodes[0]!.action).toBe('restart');
  });

  it('the card holds a rollback of the sent block (it was refused): restart', async () => {
    const { a, drawn } = await drawnNode();
    await prisma.node.update({
      where: { id: a },
      data: { chainStatus: { running: true, reservedPorts: [], refused: [row], rolledBack: { reason: 'x', at: '2026-12-08T10:00:00Z' }, rolledBackSentHash: drawn.chainSentHash } },
    });
    expect((await ask(a)).nodes[0]!.action).toBe('restart');
  });
});
