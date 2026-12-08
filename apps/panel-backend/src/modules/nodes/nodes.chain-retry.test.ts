import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';
import { stubNodeRoster } from '../../../tests/helpers/node-roster.js';
import { inboundSyncQueue } from '../inbounds/inbounds.queue.js';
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
    const res = await app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload: { key: 'abc123' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(retry).toHaveBeenCalledWith('abc123');
    expect(await desired(id)).toBe(before + 1n);
  });

  it('"all" is the default key', async () => {
    const id = await node(['chain-retry'], [row]);
    const retry = vi.spyOn(NodeTransport.prototype, 'retryChain').mockResolvedValue(undefined);
    const res = await app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload: {} });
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
    const res = await app.inject({ method: 'POST', url: `/api/nodes/${id}/chain/retry`, headers: auth(), payload: { key: 'abc123' } });
    expect(res.statusCode).toBe(502);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(await desired(id)).toBe(before);
  });
});
