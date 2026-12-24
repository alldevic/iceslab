import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * The shop finds the subscriber a webhook is about by the id it reads off the
 * facade. A different identity on the wire is delivered, answered 200 and acted
 * on by nobody, so for every event the panel sends, `payload.user.id` is held
 * against the `id` a facade read gives for the same user.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
let app: FastifyInstance;
let prisma: any;
let redis: any;
let webhook: any;
/** Bodies the shop would have received, parsed. */
const sent: any[] = [];
/* eslint-enable @typescript-eslint/no-explicit-any */

const PREFIX = 'rw';
const HOUR = 3_600_000;
const token = `icp_rwident_${Date.now()}`;
const tokenHash = createHash('sha256').update(token).digest('hex');
const headers = { authorization: `Bearer ${token}` };
const userIds: string[] = [];
let seq = 0;

beforeAll(async () => {
  process.env['REMNAWAVE_COMPAT_ENABLED'] = 'true';
  process.env['REMNAWAVE_COMPAT_PREFIX'] = PREFIX;
  process.env['REMNAWAVE_COMPAT_WEBHOOK_URL'] = 'http://127.0.0.1:9/panel';
  process.env['REMNAWAVE_COMPAT_WEBHOOK_SECRET'] = 'identity-secret';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200 } as Response;
    }),
  );
  const [{ buildApp }, prismaMod] = await Promise.all([import('../../app.js'), import('../../prisma.js')]);
  prisma = prismaMod.prisma;
  redis = (await import('../../lib/infra/redis.js')).redis;
  webhook = await import('./remnawave.webhook.js');
  (await import('./remnawave.webhook.events.js')).registerRemnawaveWebhookEmitter();
  app = await buildApp();
  await app.ready();
  await prisma.apiToken.create({ data: { name: `rwident-${Date.now()}`, tokenHash, scopes: [] } });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const id of userIds) {
    const keys: string[] = await redis.keys(`rw:expnotify:${id}:*`);
    if (keys.length) await redis.del(...keys);
  }
  await prisma.wgDevice.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.userTraffic.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.apiToken.deleteMany({ where: { tokenHash } });
  await app.close();
});

/** A buyer made over the facade, with a Telegram account or with mail only. */
async function makeUser(opts: { telegram: boolean; expiresInMs?: number }) {
  seq += 1;
  const username = `rwident_${Date.now()}_${seq}`;
  const email = `${username}@example.test`;
  const res = await app.inject({
    method: 'POST',
    url: `/${PREFIX}/api/users`,
    headers,
    payload: {
      username,
      email,
      ...(opts.telegram ? { telegramId: Date.now() + seq } : {}),
      expireAt: new Date(Date.now() + (opts.expiresInMs ?? 30 * 24 * HOUR)).toISOString(),
    },
  });
  expect(res.statusCode).toBe(201);
  const row = await prisma.user.findFirstOrThrow({ where: { username }, select: { id: true } });
  userIds.push(row.id);
  return { id: row.id as string, username, email };
}

/** The webhook `name` about this buyer (found by mail, not by the id under
 *  test) names them by the id the facade reads them back with. */
async function expectFacadeId(name: string, user: { username: string; email: string }) {
  const read = await app.inject({ method: 'GET', url: `/${PREFIX}/api/users/by-username/${user.username}`, headers });
  const facadeId = read.json().response.id as number;
  expect(typeof facadeId).toBe('number');

  const find = () => sent.find((b) => b.name === name && b.payload.user.email === user.email);
  await vi.waitFor(() => expect(find()).toBeDefined(), { timeout: 15_000 });
  const about = find().payload.user;
  expect(about.id).toBe(facadeId);
  expect(about).not.toHaveProperty('uuid');
  expect(about).not.toHaveProperty('userUuid');
}

describe('a webhook names the buyer by the id the facade reads them by', () => {
  it('user.expired', async () => {
    const { nodeUsersQueue } = await import('../users/users.queue.js');
    vi.spyOn(nodeUsersQueue, 'addBulk').mockResolvedValue([] as never);
    vi.spyOn(nodeUsersQueue, 'add').mockResolvedValue({} as never);
    const user = await makeUser({ telegram: false });
    await prisma.user.update({ where: { id: user.id }, data: { expireAt: new Date(Date.now() - HOUR) } });

    await (await import('../users/users.cron.js')).findExpiredUsers();

    await expectFacadeId('user.expired', user);
  });

  it('user.expires_in_{24,48,72}_hours, from the scan', async () => {
    const stages = [
      { stage: '24', user: await makeUser({ telegram: true, expiresInMs: 10 * HOUR }) },
      { stage: '48', user: await makeUser({ telegram: false, expiresInMs: 40 * HOUR }) },
      { stage: '72', user: await makeUser({ telegram: true, expiresInMs: 70 * HOUR }) },
    ];

    await webhook.scanRemnaExpiryNotifications();

    for (const s of stages) await expectFacadeId(`user.expires_in_${s.stage}_hours`, s.user);
  });

  it('user_hwid_devices.added for an HWID device', async () => {
    const user = await makeUser({ telegram: true });
    const hwid = await import('../hwid/hwid.service.js');

    await hwid.enforceHwid(user.id, `rwident-${user.id}`, 5, {});

    await expectFacadeId('user_hwid_devices.added', user);
  });

  it('user_hwid_devices.added for the first use of a WireGuard device', async () => {
    const user = await makeUser({ telegram: false });
    const { ensureDevices } = await import('../wg-devices/wg-devices.service.js');
    const { creditDeviceTraffic } = await import('../wg-devices/wg-devices.stats.js');
    const device = (await ensureDevices(user.id, 1)).devices[0]!;

    await creditDeviceTraffic(
      [{ userId: user.id, peers: [{ publicKey: device.publicKey, bytesIn: 10, bytesOut: 10, lastHandshake: Math.floor(Date.now() / 1000) }] }] as never,
      new Date(),
    );

    await expectFacadeId('user_hwid_devices.added', user);
  });
});
