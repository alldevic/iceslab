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
import { awgInterfacesInChain, getChainForNode } from './cascade.service.js';
import { chainBaseline, chainRestartNodesOf } from './chain-restart.js';
import { deadCascadeIds } from './cascade-exclusive.js';
import { onTransactionClient } from '../../prisma.js';

/**
 * 25.3: the dry run of the forecast (cache, nested transaction, sequential reads), the other cascades a save moves,
 * restart or stop per node.
 *
 * (23.5 text) a save that would restart a chain is refused with 409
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
  await prisma.node.update({ where: { id }, data: { agentFeatures: ['chain-failover-2', 'chain-rollback-2'] } });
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


describe('the dry run of the forecast (25.3)', () => {
  it('neither reads nor writes the shared ownership cache', async () => {
    const { a, z, c } = await setup();
    // A second cascade on the same nodes, switched off: switching it on inside the run makes it dead there.
    const res = await app.inject({ method: 'POST', url: '/api/cascades', headers: auth(), payload: { name: 'twin', enabled: false, ...body(a, z, undefined) } });
    expect(res.statusCode, res.body).toBe(201);
    const twin = JSON.parse(res.body).id as string;
    expect([...(await deadCascadeIds())]).toEqual([]); // the cache now holds the committed state
    const seen: string[][] = [];
    const render = async () => {
      seen.push([...(await deadCascadeIds())]);
      return null;
    };
    const baseline = await chainBaseline(async () => ({ x: 1 }), [a]);
    await chainRestartNodesOf(render, baseline, async (tx) => {
      await tx.cascade.update({ where: { id: twin }, data: { enabled: true } });
    });
    // Read through the transaction, not from the cache that said "nobody is dead".
    expect(seen).toEqual([[twin]]);
    // And nothing of the run is left for the next reader.
    expect([...(await deadCascadeIds())]).toEqual([]);
    expect(c.id).not.toBe(twin);
  });

  it('a nested prisma.$transaction in the run is an error, not a second transaction that commits', async () => {
    await prisma.$transaction(async (tx) => {
      await expect(onTransactionClient(tx, async () => prisma.$transaction(async () => 1))).rejects.toThrow(/dry run/);
    });
  });

  /** The most queries a transaction client has in flight at once while `run` reads through it. */
  async function mostInFlight(run: () => Promise<unknown>): Promise<number> {
    let inflight = 0;
    let most = 0;
    await prisma.$transaction(async (tx) => {
      const counted = new Proxy(tx, {
        get(t, p) {
          const delegate = Reflect.get(t, p, t) as unknown;
          if (!delegate || typeof delegate !== 'object') return delegate;
          return new Proxy(delegate as object, {
            get(m, k) {
              const f = Reflect.get(m, k, m) as unknown;
              if (typeof f !== 'function') return f;
              return (...args: unknown[]) => {
                inflight += 1;
                most = Math.max(most, inflight);
                return Promise.resolve((f as (...a: unknown[]) => unknown).apply(m, args)).finally(() => {
                  inflight -= 1;
                });
              };
            },
          });
        },
      }) as typeof tx;
      await onTransactionClient(counted, run);
    });
    return most;
  }

  it('reads the chain one query at a time', async () => {
    const { a } = await setup();
    let drawn: unknown = null;
    const most = await mostInFlight(async () => {
      drawn = await getChainForNode(a);
    });
    expect(drawn).not.toBeNull();
    expect(most).toBe(1);
  });

  it('26.3: awgInterfacesInChain asks for the three interfaces one after another', async () => {
    const { a } = await setup();
    // The entry hands over every protocol in its list: xray, both AmneziaWG interfaces and WireGuard.
    await prisma.cascadePosition.updateMany({ data: { entryProtocols: ['xray', 'amneziawg', 'wireguard'] } });
    const most = await mostInFlight(() => awgInterfacesInChain(a));
    expect(most).toBe(1);
  });
});

describe('restart or stop, per node (25.3)', () => {
  it('a block that changes is a restart, a chain withdrawn is a stop, and the text says what each costs', async () => {
    const { a, z, c } = await setup();
    await pushBoth(a, z);
    const restart = await put(c.id, body(a, z, c.directions[0]!.id, {}, { linkProtocol: 'hy2' }));
    expect(restart.statusCode, restart.body).toBe(409);
    const r = JSON.parse(restart.body);
    expect(r.nodes.map((n: { action: string }) => n.action)).toEqual(['restart', 'restart']);
    expect(r.estimatedDropSeconds).toBeGreaterThan(0); // the old fields stay
    expect(r.rollbackWindowSeconds).toBe(45);
    expect(r.message).toContain('45 seconds');
    expect(r.message).not.toContain('for good');
    expect(r.nodes.map((n: { rollback: boolean }) => n.rollback)).toEqual([true, true]);

    const stop = await put(c.id, { enabled: false });
    expect(stop.statusCode, stop.body).toBe(409);
    const s = JSON.parse(stop.body);
    expect(s.nodes.map((n: { action: string }) => n.action)).toEqual(['stop', 'stop']);
    expect(s.message).toContain('for good');
    expect(s.message).not.toContain('45 seconds');
    expect((await prisma.cascade.findUniqueOrThrow({ where: { id: c.id } })).enabled).toBe(true);
  });

  it('26.3: the text promises the rollback only to agents that have it', async () => {
    const { a, z, c } = await setup();
    await pushBoth(a, z);
    // ru-01 runs an agent from before 24.1: no rollback; nl-01 keeps it.
    await prisma.node.update({ where: { id: a }, data: { agentFeatures: ['chain-failover-2'] } });
    const res = await put(c.id, body(a, z, c.directions[0]!.id, {}, { linkProtocol: 'hy2' }));
    expect(res.statusCode, res.body).toBe(409);
    const r = JSON.parse(res.body);
    expect(r.nodes.map((n: { name: string; rollback: boolean }) => [n.name, n.rollback])).toEqual([['nl-01', true], ['ru-01', false]]);
    expect(r.message).toContain('on nl-01: connections through it drop');
    expect(r.message).toMatch(/restarts the chain on nl-01.*puts the previous one back within 45 seconds/);
    expect(r.message).toMatch(/restarts the chain on ru-01.*no rollback.*stays/);
    // Nobody with a rollback: no promise at all.
    await prisma.node.update({ where: { id: z }, data: { agentFeatures: ['chain-failover-2'] } });
    const none = JSON.parse((await put(c.id, body(a, z, c.directions[0]!.id, {}, { linkProtocol: 'hy2' }))).body);
    expect(none.message).not.toContain('puts the previous one back');
    expect(none.message).toContain('no rollback');
  });

  it('the window is the operator\'s chainRollbackSec when set', async () => {
    const { a, z, c } = await setup();
    await pushBoth(a, z);
    await prisma.appSetting.create({ data: { key: 'chainRollbackSec', value: 90 } });
    const res = await put(c.id, body(a, z, c.directions[0]!.id, {}, { linkProtocol: 'hy2' }));
    expect(JSON.parse(res.body).rollbackWindowSeconds).toBe(90);
  });

  it('names the nodes of another cascade the save moves, marked moved', async () => {
    const { a, z, c } = await setup();
    const [b, y] = [await makeNode('ru-02'), await makeNode('nl-02')];
    // A pair stored before the one-cascade-per-node rule: `twin` shares nl-01 with the older cascade and is dead.
    const made = await app.inject({ method: 'POST', url: '/api/cascades', headers: auth(), payload: { name: 'twin', enabled: false, ...body(b, z, undefined) } });
    expect(made.statusCode, made.body).toBe(201);
    const twin = JSON.parse(made.body).id as string;
    await prisma.cascade.update({ where: { id: twin }, data: { enabled: true } });
    // ru-02 held a chain once (its stamp stays after a cascade dies); the older cascade leaves nl-01, which revives `twin`.
    await prisma.node.update({ where: { id: b }, data: { chainSentHash: 'f'.repeat(64), chainSentRestartHash: 'e'.repeat(64) } });
    await pushBoth(a);
    const res = await put(c.id, body(a, y, c.directions[0]!.id));
    expect(res.statusCode, res.body).toBe(409);
    const nodes = JSON.parse(res.body).nodes as { id: string; name: string; moved?: boolean }[];
    expect(nodes.find((n) => n.id === b)).toMatchObject({ name: 'ru-02', moved: true, action: 'restart' });
    expect(nodes.find((n) => n.id === a)?.moved).toBeUndefined();
    // Nothing was written.
    expect((await prisma.cascadeDirectionNode.findMany({ where: { nodeId: y } })).length).toBe(0);
  });
});
