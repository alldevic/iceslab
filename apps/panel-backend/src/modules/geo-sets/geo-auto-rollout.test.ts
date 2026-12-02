import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { ROOT, datFile, domain, site } from '../../../tests/helpers/geo-dat.js';
import { eventBus } from '../../lib/infra/event-bus.js';
import { ingestGeoFile } from './geo-sets.store.js';
import { geoSetsQueue } from './geo-sets.queue.js';
import { patchSet, getGeoSet } from './geo-sets.service.js';
import { inRolloutWindow, runGeoAutoRollout } from './geo-auto-rollout.js';
import { pruneGeoVersions } from './geo-retention.js';
import { getPanelTimezone } from '../settings/settings.service.js';
import { UpdateSettingsSchema } from '../settings/settings.schemas.js';

const notified = vi.hoisted(() => [] as string[]);
vi.mock('../../lib/notify/telegram-notify.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/notify/telegram-notify.js')>()),
  notifyTelegramAsync: (text: string) => void notified.push(text),
}));

const lists = (extra = 'x.com') =>
  datFile(site('ADS', domain(ROOT, 'a.com'), domain(ROOT, extra)), site('RU', domain(ROOT, 'd.ru')));

async function verifiedSet(name = 'mylist', bytes = lists()) {
  const s = await prisma.geoSet.create({ data: { name, kind: 'geosite', sourceType: 'upload', filename: `${name}.dat` }, select: { id: true } });
  const out = await ingestGeoFile(s.id, { bytes });
  if (out.status !== 'verified') throw new Error('fixture');
  return s.id;
}

async function policy(name: string, domains: string[]) {
  return (
    await prisma.nodePolicy.create({
      data: { name, rules: { create: [{ position: 0, matchDomain: domains, matchIp: [], matchProtocol: [], actionKind: 'block' }] } },
      select: { id: true },
    })
  ).id;
}

/** A node whose rules name the set and that reported a file other than the set's. */
async function behindNode(name: string, policyId: string) {
  return prisma.node.create({
    data: {
      name,
      address: `${name}.example.com:1337`,
      protocol: 'xray',
      heartbeatSecret: randomBytes(32),
      policyId,
      geo: { version: 'x', files: [{ name: 'iceslab-mylist.dat', sha256: 'ab'.repeat(32), size: 1 }], observedAt: new Date().toISOString() },
    },
    select: { id: true },
  });
}

const at = (iso: string) => new Date(iso);

beforeEach(async () => {
  await cleanDatabase();
  notified.length = 0;
  vi.restoreAllMocks();
  vi.spyOn(geoSetsQueue, 'add').mockResolvedValue({} as never);
});

afterAll(async () => {
  await geoSetsQueue.close();
  await prisma.$disconnect();
  await closeRedis();
});

describe('the window', () => {
  it('is inside from the start to just before the end, in the panel time zone', () => {
    expect(inRolloutWindow('03:00-05:00', at('2026-12-02T03:00:00Z'), 'UTC')).toBe(true);
    expect(inRolloutWindow('03:00-05:00', at('2026-12-02T04:59:00Z'), 'UTC')).toBe(true);
    expect(inRolloutWindow('03:00-05:00', at('2026-12-02T05:00:00Z'), 'UTC')).toBe(false);
    expect(inRolloutWindow('03:00-05:00', at('2026-12-02T02:59:00Z'), 'UTC')).toBe(false);
    // 00:30 UTC is 03:30 in Moscow (UTC+3, no DST), 10:30 UTC is 13:30.
    expect(inRolloutWindow('03:00-05:00', at('2026-12-02T00:30:00Z'), 'Europe/Moscow')).toBe(true);
    expect(inRolloutWindow('03:00-05:00', at('2026-12-02T03:30:00Z'), 'Europe/Moscow')).toBe(false);
  });

  it('may cross midnight', () => {
    expect(inRolloutWindow('22:00-06:00', at('2026-12-02T23:30:00Z'), 'UTC')).toBe(true);
    expect(inRolloutWindow('22:00-06:00', at('2026-12-02T05:59:00Z'), 'UTC')).toBe(true);
    expect(inRolloutWindow('22:00-06:00', at('2026-12-02T06:00:00Z'), 'UTC')).toBe(false);
    expect(inRolloutWindow('22:00-06:00', at('2026-12-02T12:00:00Z'), 'UTC')).toBe(false);
    // 20:00 UTC is 23:00 in Moscow.
    expect(inRolloutWindow('22:00-06:00', at('2026-12-02T20:00:00Z'), 'Europe/Moscow')).toBe(true);
  });

  it('no window means any time', () => {
    expect(inRolloutWindow(null, at('2026-12-02T12:00:00Z'), 'UTC')).toBe(true);
  });
});

describe('the panel time zone setting', () => {
  it('accepts an IANA name and refuses the rest', () => {
    expect(UpdateSettingsSchema.safeParse({ panelTimezone: 'Europe/Moscow' }).success).toBe(true);
    expect(UpdateSettingsSchema.safeParse({ panelTimezone: 'UTC' }).success).toBe(true);
    expect(UpdateSettingsSchema.safeParse({ panelTimezone: 'Mars/Olympus' }).success).toBe(false);
    expect(UpdateSettingsSchema.safeParse({ panelTimezone: '+03:00' }).success).toBe(false);
  });

  it('reads UTC when nothing (or a damaged value) is saved', async () => {
    expect(await getPanelTimezone()).toBe('UTC');
    await prisma.appSetting.create({ data: { key: 'panelTimezone', value: 'Europe/Moscow' } });
    expect(await getPanelTimezone()).toBe('Europe/Moscow');
    await prisma.appSetting.update({ where: { key: 'panelTimezone' }, data: { value: 'nowhere' } });
    expect(await getPanelTimezone()).toBe('UTC');
  });
});

describe('the set fields', () => {
  it('are saved by PATCH and shown on the set, a bad window is refused', async () => {
    const id = await verifiedSet();
    expect(await getGeoSet(id)).toMatchObject({ autoRollout: false, autoRolloutWindow: null });
    expect(await patchSet(id, { autoRollout: true, autoRolloutWindow: '22:00-06:00' })).toMatchObject({ autoRollout: true, autoRolloutWindow: '22:00-06:00' });
    await expect(patchSet(id, { autoRolloutWindow: '25:00-06:00' })).rejects.toMatchObject({ reason: 'window' });
    await expect(patchSet(id, { autoRolloutWindow: '03:00-03:00' })).rejects.toMatchObject({ reason: 'window' });
    expect(await patchSet(id, { autoRolloutWindow: null })).toMatchObject({ autoRolloutWindow: null });
  });
});

describe('the automatic rollout', () => {
  async function setup(window: string | null = '03:00-05:00', domains = ['ext:mylist:ads']) {
    const id = await verifiedSet();
    const p = await policy('no-ads', domains);
    const node = await behindNode('ru-01', p);
    await prisma.geoSet.update({ where: { id }, data: { autoRollout: true, autoRolloutWindow: window } });
    return { id, node: node.id };
  }

  it('rolls out inside the window, and not outside it', async () => {
    const { id, node } = await setup();
    const emitted = vi.spyOn(eventBus, 'emit');
    expect(await runGeoAutoRollout(at('2026-12-02T12:00:00Z'), 'UTC')).toEqual({ rolledOut: [], blocked: [] });
    expect(await prisma.nodeGeoPin.count()).toBe(0);

    expect(await runGeoAutoRollout(at('2026-12-02T03:10:00Z'), 'UTC')).toEqual({ rolledOut: ['mylist'], blocked: [] });
    expect(await prisma.nodeGeoPin.count()).toBe(1);
    expect(emitted).toHaveBeenCalledWith('geo.rolledOut', { geoSetId: id, nodeIds: [node] });
  });

  it('reads the window by the panel time zone', async () => {
    await setup();
    // 12:00 UTC is 15:00 in Moscow: outside; 00:10 UTC is 03:10 in Moscow: inside.
    expect((await runGeoAutoRollout(at('2026-12-02T12:00:00Z'), 'Europe/Moscow')).rolledOut).toEqual([]);
    expect((await runGeoAutoRollout(at('2026-12-02T00:10:00Z'), 'Europe/Moscow')).rolledOut).toEqual(['mylist']);
  });

  it('takes the zone from the settings when none is passed', async () => {
    await setup();
    await prisma.appSetting.create({ data: { key: 'panelTimezone', value: 'Europe/Moscow' } });
    expect((await runGeoAutoRollout(at('2026-12-02T03:10:00Z'))).rolledOut).toEqual([]);
    expect((await runGeoAutoRollout(at('2026-12-02T00:10:00Z'))).rolledOut).toEqual(['mylist']);
  });

  it('leaves alone a set without the flag, a set whose nodes are not behind, and an unverified one', async () => {
    const { id, node } = await setup(null);
    await prisma.geoSet.update({ where: { id }, data: { autoRollout: false } });
    expect((await runGeoAutoRollout(at('2026-12-02T03:10:00Z'), 'UTC')).rolledOut).toEqual([]);
    await prisma.geoSet.update({ where: { id }, data: { autoRollout: true } });
    const v = await prisma.geoSetVersion.findFirstOrThrow({ where: { geoSetId: id } });
    await prisma.node.update({ where: { id: node }, data: { geo: { version: 'x', files: [{ name: 'iceslab-mylist.dat', sha256: v.sha256, size: v.sizeBytes }], observedAt: new Date().toISOString() } } });
    expect((await runGeoAutoRollout(at('2026-12-02T03:10:00Z'), 'UTC')).rolledOut).toEqual([]);
    await prisma.node.update({ where: { id: node }, data: { geo: { version: 'x', files: [], observedAt: new Date().toISOString() } } });
    await prisma.geoSet.update({ where: { id }, data: { status: 'broken' } });
    expect((await runGeoAutoRollout(at('2026-12-02T03:10:00Z'), 'UTC')).rolledOut).toEqual([]);
  });

  it('a plan that breaks rules sends nothing, tells once per version, and emits the event', async () => {
    const { id } = await setup('03:00-05:00', ['ext:mylist:ads', 'ext:mylist:gone']);
    const emitted = vi.spyOn(eventBus, 'emit');
    const when = at('2026-12-02T03:10:00Z');

    expect(await runGeoAutoRollout(when, 'UTC')).toEqual({ rolledOut: [], blocked: ['mylist'] });
    expect(await prisma.nodeGeoPin.count()).toBe(0);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toContain('mylist');
    expect(notified[0]).toContain('ext:mylist:gone');
    const version = (await getGeoSet(id)).current!.version;
    expect(emitted).toHaveBeenCalledWith('geo.autoRolloutBlocked', {
      geoSetId: id,
      geoSetName: 'mylist',
      version,
      breaks: [{ entry: 'ext:mylist:gone', uses: 1 }],
    });

    // The next ticks, same version: still blocked, no second notice, no second event.
    emitted.mockClear();
    await runGeoAutoRollout(at('2026-12-02T03:20:00Z'), 'UTC');
    await runGeoAutoRollout(at('2026-12-03T03:20:00Z'), 'UTC');
    expect(notified).toHaveLength(1);
    expect(emitted).not.toHaveBeenCalledWith('geo.autoRolloutBlocked', expect.anything());

    // A new version that still breaks: a new notice.
    const out = await ingestGeoFile(id, { bytes: lists('y.com') });
    expect(out.status).toBe('verified');
    await runGeoAutoRollout(at('2026-12-03T03:30:00Z'), 'UTC');
    expect(notified).toHaveLength(2);
    expect(emitted).toHaveBeenCalledWith('geo.autoRolloutBlocked', expect.objectContaining({ geoSetId: id }));
  });

  it('outside the window a breaking plan is not even planned, so nobody is told at noon', async () => {
    await setup('03:00-05:00', ['ext:mylist:gone']);
    expect(await runGeoAutoRollout(at('2026-12-02T12:00:00Z'), 'UTC')).toEqual({ rolledOut: [], blocked: [] });
    expect(notified).toHaveLength(0);
  });
});

describe('the version clean-up', () => {
  const version = (setId: string, i: number) =>
    ingestGeoFile(setId, { bytes: lists(`v${i}.com`) }).then(async (o) => {
      if (o.status !== 'verified') throw new Error('fixture');
      const v = await prisma.geoSetVersion.findFirstOrThrow({ where: { geoSetId: setId }, orderBy: { createdAt: 'desc' } });
      // Spread the fetch times so "latest" is by order, not by a tie.
      await prisma.geoSetVersion.update({ where: { id: v.id }, data: { fetchedAt: new Date(Date.UTC(2026, 0, i + 1)) } });
      return v.id;
    });

  it('keeps the current, the pinned and the latest N; deletes the rest and the blobs nobody uses', async () => {
    const id = await verifiedSet('mylist', lists('v0.com'));
    const ids = [(await prisma.geoSetVersion.findFirstOrThrow({ where: { geoSetId: id } })).id];
    await prisma.geoSetVersion.update({ where: { id: ids[0]! }, data: { fetchedAt: new Date(Date.UTC(2026, 0, 1)) } });
    for (let i = 1; i <= 6; i++) ids.push(await version(id, i));
    const p = await policy('no-ads', ['ext:mylist:ads']);
    const node = await behindNode('ru-01', p);
    // A node still stands on the oldest version.
    await prisma.nodeGeoPin.create({ data: { nodeId: node.id, geoSetId: id, versionId: ids[0]! } });
    // The current is an old one (a rollback by hand): it stays too.
    await prisma.geoSet.update({ where: { id }, data: { currentVersionId: ids[2]! } });

    const r = await pruneGeoVersions(3);
    const left = (await prisma.geoSetVersion.findMany({ where: { geoSetId: id }, select: { id: true } })).map((v) => v.id).sort();
    // pinned 0, current 2, latest three 4, 5, 6.
    expect(left).toEqual([ids[0]!, ids[2]!, ids[4]!, ids[5]!, ids[6]!].sort());
    expect(r.versions).toBe(2);
    expect(r.blobs).toBe(2);
    expect(r.bytes).toBeGreaterThan(0);
    expect(await prisma.geoBlob.count()).toBe(5);
    expect(await pruneGeoVersions(3)).toEqual({ versions: 0, blobs: 0, bytes: 0 });
  });

  it('keeps a blob that a kept version of another set still holds', async () => {
    const a = await verifiedSet('seta', lists('shared.com'));
    const b = await verifiedSet('setb', lists('shared.com'));
    const shared = (await prisma.geoSetVersion.findFirstOrThrow({ where: { geoSetId: a } })).sha256;
    // Set a moves on twice; its first version is dropped with keep 0, but set b
    // still stands on the same content.
    await version(a, 1);
    await version(a, 2);
    const r = await pruneGeoVersions(0);
    expect(await prisma.geoSetVersion.count({ where: { geoSetId: a } })).toBe(1);
    expect(await prisma.geoSetVersion.count({ where: { geoSetId: b } })).toBe(1);
    expect(await prisma.geoBlob.findUnique({ where: { sha256: shared } })).not.toBeNull();
    expect(r.versions).toBe(2);
    expect(r.blobs).toBe(1);
  });
});
