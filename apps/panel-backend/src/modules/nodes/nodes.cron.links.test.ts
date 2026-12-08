import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { ChainLinkStat, HealthcheckResponse, StoredChainStatus } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { inboundSyncQueue } from '../inbounds/inbounds.queue.js';
import { notifyTelegramAsync } from '../../lib/notify/telegram-notify.js';
import { eventBus } from '../../lib/infra/event-bus.js';
import { registerCascadeEventHandlers } from '../cascades/cascade.events.js';
import { NodeTransport } from './nodes.transport.js';
import { pollNodeStatuses } from './nodes.cron.js';
import { announceDownLinks } from './chain-links.js';

vi.mock('../../lib/notify/telegram-notify.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/notify/telegram-notify.js')>()),
  notifyTelegramAsync: vi.fn(),
}));

/**
 * 23.4 B: the poller turns the agent's chain.links[] into stored link states,
 * writes only a change, and announces the changes (event, Telegram).
 * The network is the only stub; the row, the settings and the cascade lookup are real.
 */

const events: { nodeId: string; tag: string; state: string; cascades: { name: string }[] }[] = [];
eventBus.on('cascade.link-changed', (e) => {
  events.push(e);
});

let links: ChainLinkStat[] | undefined;
const member = (tag: string, extra: Partial<ChainLinkStat> = {}): ChainLinkStat => ({
  tag,
  group: 'out-d1',
  selected: false,
  failedDials2m: 0,
  ...extra,
});

async function mkNode() {
  const address = `links-${randomBytes(3).toString('hex')}.example.com:1337`;
  const n = await prisma.node.create({
    data: {
      name: 'entry-links',
      address,
      heartbeatSecret: randomBytes(32),
      status: 'online',
      chainSentAt: new Date(),
    },
  });
  return { id: n.id, address };
}

function answer(): HealthcheckResponse {
  return {
    status: 'ok',
    cores: [],
    chain: { running: true, version: '1.13.14', reservedPorts: [], ...(links ? { links } : {}) },
  } as HealthcheckResponse;
}

const stored = async (id: string) =>
  (await prisma.node.findUniqueOrThrow({ where: { id }, select: { chainStatus: true } })).chainStatus as StoredChainStatus | null;
const settle = () => new Promise((r) => setTimeout(r, 150));

beforeEach(async () => {
  await cleanDatabase();
  await inboundSyncQueue.obliterate({ force: true });
  events.length = 0;
  links = undefined;
  vi.mocked(notifyTelegramAsync).mockClear();
  registerCascadeEventHandlers();
  vi.spyOn(NodeTransport.prototype, 'healthcheck').mockImplementation(async () => answer());
  vi.spyOn(NodeTransport.prototype, 'presentedCert').mockRejectedValue(new Error('no handshake in tests'));
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await inboundSyncQueue.close();
  await prisma.$disconnect();
  await closeRedis();
});

async function poll(): Promise<void> {
  await pollNodeStatuses();
  await settle();
}

describe('pollNodeStatuses: cascade links (23.4)', () => {
  it('stores states, not the raw rows; counters moving do not rewrite the row', async () => {
    const n = await mkNode();
    links = [member('m1', { selected: true, lastDelayMs: 80 }), member('m2', { lastDelayMs: 120 })];
    await poll();
    const first = await stored(n.id);
    expect(first).not.toHaveProperty('links');
    expect(first!.linkStates!.map((s) => [s.tag, s.state])).toEqual([['m1', 'up'], ['m2', 'up']]);
    const before = await prisma.node.findUniqueOrThrow({ where: { id: n.id }, select: { updatedAt: true } });
    await new Promise((r) => setTimeout(r, 20));
    links = [member('m1', { selected: true, lastDelayMs: 91, failedDials2m: 6 }), member('m2', { lastDelayMs: 99, consecutiveFails: 1 })];
    await poll();
    const after = await prisma.node.findUniqueOrThrow({ where: { id: n.id }, select: { updatedAt: true } });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(events).toEqual([]);
  });

  it('down: written, one event, one Telegram naming the cascade; no repeat while it stays down', async () => {
    const n = await mkNode();
    const peer = await prisma.node.create({
      data: { name: 'peer', address: 'peer.example.com:1337', heartbeatSecret: randomBytes(32), status: 'disabled' },
    });
    const c = await prisma.cascade.create({ data: { name: 'ru-nl', enabled: true, mode: 'chain', hideHopsFromSub: true } });
    await prisma.cascadeLink.create({
      data: { cascadeId: c.id, fromNodeId: n.id, toNodeId: peer.id, directionTag: 1, port: 24000, protocol: 'vless', config: {} } as never,
    });
    links = [member('out-d1-0', { selected: true }), member('out-d1-0-b1', { failedDials2m: 250 })];
    await poll();
    expect((await stored(n.id))!.linkStates!.find((s) => s.tag === 'out-d1-0-b1')!.state).toBe('down');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ nodeId: n.id, tag: 'out-d1-0-b1', state: 'down', cascades: [{ name: 'ru-nl' }] });
    expect(vi.mocked(notifyTelegramAsync)).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(notifyTelegramAsync).mock.calls[0]![0])).toContain('ru-nl');
    await poll();
    expect(events).toHaveLength(1);
  });

  it('up again after two quiet polls (no hold): written, one event, one Telegram', async () => {
    await prisma.appSetting.create({ data: { key: 'linkRecoverHold', value: 0 } });
    const n = await mkNode();
    links = [member('m1', { failedDials2m: 250 })];
    await poll();
    links = [member('m1')];
    await poll();
    expect((await stored(n.id))!.linkStates![0]).toMatchObject({ state: 'down', recovering: 1 });
    expect(events).toHaveLength(1);
    await poll();
    expect((await stored(n.id))!.linkStates![0]!.state).toBe('up');
    expect(events.map((e) => e.state)).toEqual(['down', 'up']);
    expect(vi.mocked(notifyTelegramAsync)).toHaveBeenCalledTimes(2);
  });

  it('linkAlerts off: the state is still stored, nothing is announced', async () => {
    await prisma.appSetting.create({ data: { key: 'linkAlerts', value: false } });
    const n = await mkNode();
    links = [member('m1', { failedDials2m: 250 })];
    await poll();
    expect((await stored(n.id))!.linkStates![0]!.state).toBe('down');
    expect(events).toEqual([]);
    expect(vi.mocked(notifyTelegramAsync)).not.toHaveBeenCalled();
  });

  it('24.5: a cascade without a backup: one link failing is one down and one up, each naming the cascade and the step', async () => {
    await prisma.appSetting.create({ data: { key: 'linkRecoverHold', value: 0 } });
    const n = await mkNode();
    const peer = await prisma.node.create({
      data: { name: 'exit-nl', address: 'peer2.example.com:1337', heartbeatSecret: randomBytes(32), status: 'disabled' },
    });
    const c = await prisma.cascade.create({ data: { name: 'ru-nl', enabled: true, mode: 'chain', hideHopsFromSub: true } });
    await prisma.cascadeLink.create({
      data: { cascadeId: c.id, fromNodeId: n.id, toNodeId: peer.id, directionTag: 1, port: 24000, protocol: 'vless', config: {} } as never,
    });
    // what an agent before 24.2 reports: the Auto group and the leg, the same dials
    links = [
      { tag: 'out-d0', failedDials2m: 130 },
      { tag: 'out-d1', failedDials2m: 130 },
    ];
    await poll();
    expect((await stored(n.id))!.linkStates!.map((s) => s.tag)).toEqual(['out-d1']);
    links = undefined;
    await poll();
    await poll();
    expect(events.map((e) => [e.tag, e.state])).toEqual([
      ['out-d1', 'down'],
      ['out-d1', 'up'],
    ]);
    const texts = vi.mocked(notifyTelegramAsync).mock.calls.map((x) => String(x[0]));
    expect(texts).toHaveLength(2);
    for (const t of texts) {
      expect(t).toContain('ru-nl');
      expect(t).toContain('step: `entry-links -> exit-nl`');
    }
  });

  it('24.5: a pool direction without a backup is one link: one down, one up, naming the cascade', async () => {
    await prisma.appSetting.create({ data: { key: 'linkRecoverHold', value: 0 } });
    const n = await mkNode();
    const peer = await prisma.node.create({
      data: { name: 'exit-pool', address: 'peer4.example.com:1337', heartbeatSecret: randomBytes(32), status: 'disabled' },
    });
    const c = await prisma.cascade.create({ data: { name: 'ru-pool', enabled: true, mode: 'chain', hideHopsFromSub: true } });
    await prisma.cascadeLink.create({
      data: { cascadeId: c.id, fromNodeId: n.id, toNodeId: peer.id, directionTag: 1, port: 24002, protocol: 'vless', config: {} } as never,
    });
    links = [{ tag: 'out-d1', failedDials2m: 400 }];
    await poll();
    links = undefined;
    await poll();
    await poll();
    expect(events.map((e) => [e.tag, e.state])).toEqual([['out-d1', 'down'], ['out-d1', 'up']]);
    for (const t of vi.mocked(notifyTelegramAsync).mock.calls.map((x) => String(x[0]))) {
      expect(t).toContain('ru-pool');
      expect(t).toContain('step:');
    }
  });

  it('24.5: the hold keeps a link that was quiet for two polls down', async () => {
    const n = await mkNode();
    links = [{ tag: 'out-d1', failedDials2m: 400 }];
    await poll();
    links = undefined;
    await poll();
    await poll();
    await poll();
    expect((await stored(n.id))!.linkStates).toMatchObject([{ tag: 'out-d1', state: 'down' }]);
    expect(events.map((e) => e.state)).toEqual(['down']);
  });

  it('24.5: linkAlerts off then on: a link that is already down is announced once', async () => {
    await prisma.appSetting.create({ data: { key: 'linkAlerts', value: false } });
    const n = await mkNode();
    const peer = await prisma.node.create({
      data: { name: 'exit-de', address: 'peer3.example.com:1337', heartbeatSecret: randomBytes(32), status: 'disabled' },
    });
    const c = await prisma.cascade.create({ data: { name: 'ru-de', enabled: true, mode: 'chain', hideHopsFromSub: true } });
    await prisma.cascadeLink.create({
      data: { cascadeId: c.id, fromNodeId: n.id, toNodeId: peer.id, directionTag: 1, port: 24001, protocol: 'vless', config: {} } as never,
    });
    links = [{ tag: 'out-d1', failedDials2m: 400 }];
    await poll();
    expect(events).toEqual([]);
    const count = await announceDownLinks();
    expect(count).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ nodeId: n.id, tag: 'out-d1', state: 'down', cascades: [{ name: 'ru-de' }] });
    expect(String(vi.mocked(notifyTelegramAsync).mock.calls[0]![0])).toContain('ru-de');
  });

  it('the thresholds are the panel settings', async () => {
    await prisma.appSetting.create({ data: { key: 'linkDownDials', value: 10 } });
    const n = await mkNode();
    links = [member('m1', { failedDials2m: 10 })];
    await poll();
    expect((await stored(n.id))!.linkStates![0]!.state).toBe('down');
  });

  it('a cascade without a backup: its single leg goes down, then recovers when the agent stops listing it', async () => {
    await prisma.appSetting.create({ data: { key: 'linkRecoverHold', value: 0 } });
    const n = await mkNode();
    links = [{ tag: 'out-d1', failedDials2m: 300 }];
    await poll();
    expect((await stored(n.id))!.linkStates).toMatchObject([{ tag: 'out-d1', state: 'down' }]);
    links = undefined;
    await poll();
    await poll();
    expect((await stored(n.id))!.linkStates).toBeUndefined();
    expect(events.map((e) => e.state)).toEqual(['down', 'up']);
  });
});
