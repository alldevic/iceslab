import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

// The public subscription route of the facade (milestone 21.3): the shop's gateway
// fetches `<PANEL_API_URL>/api/sub/<short uuid>`, the facade's short uuid is the
// subscription token, and a 3xx answer is a 502 there. So the body itself, from
// the same handler as /sub. The flag is set before the first import of app/config.

let app: FastifyInstance;
let token: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cleanDatabase: any;

const REALITY = {
  security: 'reality',
  realityDest: 'www.microsoft.com:443',
  realityServerNames: ['www.microsoft.com'],
  realityPrivateKey: 'k'.repeat(43),
  realityPublicKey: 'p'.repeat(43),
  realityShortIds: ['0123abcd'],
  subprotocol: 'vless',
  network: 'raw',
};

beforeAll(async () => {
  process.env['REMNAWAVE_COMPAT_ENABLED'] = 'true';
  process.env['REMNAWAVE_COMPAT_PREFIX'] = 'rw';
  const [{ buildApp }, prismaMod, db, auth] = await Promise.all([
    import('../../app.js'),
    import('../../prisma.js'),
    import('../../../tests/helpers/db.js'),
    import('../../../tests/helpers/auth.js'),
  ]);
  prisma = prismaMod.prisma;
  cleanDatabase = db.cleanDatabase;
  app = await buildApp();
  await app.ready();
  await cleanDatabase();
  token = await auth.registerAndLogin(app);
});

afterAll(async () => {
  await app.close();
  const { closeRedis } = await import('../../lib/infra/redis.js');
  await prisma.$disconnect();
  await closeRedis();
});

let sub: string;
beforeEach(async () => {
  if (sub) return;
  const h = { authorization: `Bearer ${token}` };
  const node = await app.inject({ method: 'POST', url: '/api/nodes', headers: h, payload: { name: 'eu-1', address: 'eu1.test', protocol: 'xray' } });
  const profile = await app.inject({ method: 'POST', url: '/api/profiles', headers: h, payload: { name: 'x', protocol: 'xray', config: REALITY } });
  const binding = await app.inject({
    method: 'POST',
    url: '/api/bindings',
    headers: h,
    payload: { profileId: JSON.parse(profile.body).id, nodeId: JSON.parse(node.body).id, port: 443 },
  });
  expect(binding.statusCode, binding.body).toBe(201);
  const u = await app.inject({ method: 'POST', url: '/api/users', headers: h, payload: { username: 'alice' } });
  sub = (JSON.parse(u.body) as { subscriptionToken: string }).subscriptionToken;
});

const get = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers: { 'user-agent': 'minishop-test', accept: '*/*', ...headers } });
/** The headers a client acts on; the rest (date, request ids) differ by construction. */
const kept = (h: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(h).filter(([k]) => /^(content-type|content-disposition|profile-|subscription-|support-url|routing|announce)/i.test(k)));

describe('GET /rw/api/sub/:token with the facade on', () => {
  it('is the same answer as /sub/:token: status, body and the headers a client reads, no redirect', async () => {
    const a = await get(`/sub/${sub}`);
    const b = await get(`/rw/api/sub/${sub}`);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(b.headers['location']).toBeUndefined();
    expect(b.body).toBe(a.body);
    expect(b.body.length).toBeGreaterThan(0);
    expect(kept(b.headers)).toEqual(kept(a.headers));
  });

  it('is public: no credential but the token', async () => {
    const res = await app.inject({ method: 'GET', url: `/rw/api/sub/${sub}`, headers: { 'user-agent': 'x' } });
    expect(res.statusCode).toBe(200);
  });

  it('takes the client segment the shop appends (/api/sub/<short uuid>/<client type>) and a query', async () => {
    for (const rest of ['/singbox', '/mihomo', '?format=xrayjson', '/singbox?routing=ru-split']) {
      const a = await get(`/sub/${sub}${rest}`);
      const b = await get(`/rw/api/sub/${sub}${rest}`);
      expect(b.statusCode, rest).toBe(a.statusCode);
      expect(b.statusCode, rest).toBe(200);
      expect(b.body, rest).toBe(a.body);
    }
  });

  it('an unknown token answers as /sub does, an unknown client as well', async () => {
    for (const rest of ['/doesnotexist1234', `/${sub}/nosuchclient`]) {
      const a = await get(`/sub${rest}`);
      const b = await get(`/rw/api/sub${rest}`);
      expect(b.statusCode, rest).toBe(a.statusCode);
      expect(b.statusCode, rest).not.toBe(302);
      expect(b.body, rest).toBe(a.body);
    }
  });

  it('is logged with the token masked, like /sub', async () => {
    const { redactUrl } = await import('../../lib/infra/log-redact.js');
    // The route is read by its `:token` parameter as it is registered.
    expect(redactUrl(`/rw/api/sub/${sub}`)).not.toContain(sub);
  });
});
