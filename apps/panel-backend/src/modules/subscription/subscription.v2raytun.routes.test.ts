import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.stubEnv('GEO_SELF_HOST', 'true');
vi.stubEnv('REMNAWAVE_COMPAT_ENABLED', 'true');

const broken = vi.hoisted(() => ({ on: false }));
const warned = vi.hoisted(() => [] as string[]);
vi.mock('./subscription.v2raytun-routing.js', async (original) => {
  const real = await original<typeof import('./subscription.v2raytun-routing.js')>();
  return {
    ...real,
    buildV2raytunRouting: (input: Parameters<typeof real.buildV2raytunRouting>[0]) => {
      if (broken.on) throw new Error('builder broke');
      const built = real.buildV2raytunRouting(input);
      if (built.header === null && built.fresh) warned.push('too big');
      return built;
    },
  };
});

const { buildApp } = await import('../../app.js');
const { prisma } = await import('../../prisma.js');
const { closeRedis } = await import('../../lib/infra/redis.js');
const { cleanDatabase } = await import('../../../tests/helpers/db.js');
const { registerAndLogin } = await import('../../../tests/helpers/auth.js');
const { FULL, ROOT, cidr, datFile, domain, geoip, site } = await import('../../../tests/helpers/geo-dat.js');
const { ingestGeoFile } = await import('../geo-sets/geo-sets.store.js');
const { resetServedTagMemo } = await import('../geo-sets/geo-self-host.js');
const { resetExtListMemo } = await import('../geo-sets/geo-ext-lists.js');
const { resetPresetGeoInlineMemo } = await import('../geo-sets/geo-preset-inline.js');
const { resetV2raytunRoutingMemo } = await import('./subscription.v2raytun-routing.js');

/** The `routing` response header for v2rayTun, through the route. */
let app: FastifyInstance;
let token: string;

const work = mkdtempSync(join(tmpdir(), 'iceslab-sub-v2raytun-'));
const BIN = join(work, 'sing-box');
writeFileSync(BIN, '#!/bin/sh\nexit 0\n');
chmodSync(BIN, 0o755);

const UA = 'v2RayTun/5.0 (Android)';

beforeEach(async () => {
  vi.stubEnv('SINGBOX_BIN', BIN);
  broken.on = false;
  warned.length = 0;
  app = await buildApp();
  await cleanDatabase();
  resetServedTagMemo();
  resetExtListMemo();
  resetPresetGeoInlineMemo();
  resetV2raytunRoutingMemo();
  token = await registerAndLogin(app);
});
afterEach(async () => {
  await app.close();
});
afterAll(async () => {
  await prisma.$disconnect();
  await closeRedis();
});

const api = (method: 'POST' | 'PUT' | 'GET', url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });

async function user(): Promise<string> {
  const res = await api('POST', '/api/users', { username: 'alice' });
  const node = await api('POST', '/api/nodes', { name: 'eu-1', address: '10.0.0.1:8443' });
  const profile = await api('POST', '/api/profiles', { name: 'hy', protocol: 'hysteria', config: {} });
  await api('POST', '/api/bindings', { profileId: JSON.parse(profile.body).id, nodeId: JSON.parse(node.body).id, port: 443 });
  return (JSON.parse(res.body) as { subscriptionToken: string }).subscriptionToken;
}
async function settings(payload: object) {
  const res = await api('PUT', '/api/settings', payload);
  expect(res.statusCode, res.body).toBe(200);
}
const fetchSub = (path: string, headers: Record<string, string> = { 'user-agent': UA }) =>
  app.inject({ method: 'GET', url: path, headers });

interface Routing {
  rules: { outboundTag: string; domain?: string[]; ip?: string[] }[];
}
const routing = (res: { headers: Record<string, unknown> }): Routing =>
  JSON.parse(Buffer.from(res.headers['routing'] as string, 'base64').toString('utf8')) as Routing;
const domains = (r: Routing) => r.rules.flatMap((x) => x.domain ?? []);

async function builtin(name: 'geosite' | 'geoip', bytes: Uint8Array) {
  const s = await prisma.geoSet.create({ data: { name, kind: name, sourceType: 'builtin' }, select: { id: true } });
  if ((await ingestGeoFile(s.id, { bytes })).status !== 'verified') throw new Error('fixture');
}
async function geo() {
  await builtin(
    'geosite',
    datFile(
      site('CATEGORY-RU', domain(ROOT, 'ru'), domain(ROOT, 'outside.example.com')),
      site('CATEGORY-GOV-RU', domain(FULL, 'gov.example.org')),
      site('CN', domain(ROOT, 'baidu.com')),
    ),
  );
  await builtin('geoip', datFile(geoip('RU', cidr([5, 3, 0, 0], 16)), geoip('CN', cidr([1, 0, 1, 0], 24))));
}

describe('the v2rayTun routing header', () => {
  it('goes with plain links, built from the lists, the panel preset and the geo data; the body is unchanged', async () => {
    await geo();
    const t = await user();
    const before = await fetchSub(`/sub/${t}`);
    await settings({
      subscriptionV2raytunRouting: 'freedom',
      subscriptionRoutingPreset: 'ru-split',
      subscriptionCustomDomainLists: { direct: ['bank.example'], proxy: [], block: [] },
    });
    for (const path of [`/sub/${t}`, `/sub/${t}?format=plain`, `/sub/${t}/base64`, `/rw/api/sub/${t}`]) {
      const res = await fetchSub(path);
      expect(res.statusCode, path).toBe(200);
      expect(res.body, path).toBe(before.body);
      const r = routing(res);
      expect(domains(r), path).toEqual(['domain:bank.example', 'domain:ru', 'domain:outside.example.com', 'full:gov.example.org']);
      expect(r.rules.find((x) => x.ip)).toMatchObject({ outboundTag: 'freedom', ip: ['geoip:private', 'geoip:ru'] });
    }
  });

  it('follows the preset of ?routing= and of the user', async () => {
    await geo();
    const t = await user();
    await settings({ subscriptionV2raytunRouting: 'direct' });
    expect(domains(routing(await fetchSub(`/sub/${t}`)))).toEqual([]);
    expect(domains(routing(await fetchSub(`/sub/${t}?routing=ru-split`)))).toContain('domain:ru');
    await prisma.user.updateMany({ data: { routingPreset: 'cn-split' } });
    expect(domains(routing(await fetchSub(`/sub/${t}`)))).toEqual(['domain:baidu.com']);
  });

  it('writes out an ext: entry of the lists', async () => {
    const s = await prisma.geoSet.create({ data: { name: 'mine', kind: 'geosite', sourceType: 'upload' }, select: { id: true } });
    await ingestGeoFile(s.id, { bytes: datFile(site('MY-LIST', domain(ROOT, 'from-set.example'))) });
    await settings({
      subscriptionV2raytunRouting: 'direct',
      subscriptionCustomDomainLists: { direct: ['ext:mine:my-list'], proxy: [], block: [] },
    });
    expect(domains(routing(await fetchSub(`/sub/${await user()}`)))).toEqual(['domain:from-set.example']);
  });

  it('is not sent for other formats, other apps or the page', async () => {
    const t = await user();
    await settings({ subscriptionV2raytunRouting: 'direct' });
    for (const [path, headers] of [
      [`/sub/${t}?format=xrayjson-array`, { 'user-agent': UA }],
      [`/sub/${t}?format=raw`, { 'user-agent': UA }],
      [`/sub/${t}`, { 'user-agent': 'v2rayNG/2.0.0' }],
      [`/sub/${t}`, {}],
      [`/sub/${t}`, { 'user-agent': UA, accept: 'text/html' }],
    ] as const) {
      const res = await fetchSub(path, headers);
      expect(res.statusCode, path).toBe(200);
      expect(res.headers['routing'], JSON.stringify([path, headers])).toBeUndefined();
    }
  });

  it('off (unset, cleared or garbage in the row): the headers are those of any client', async () => {
    const t = await user();
    const names = async () => Object.keys((await fetchSub(`/sub/${t}`)).headers).sort();
    const never = await names();
    expect(never).not.toContain('routing');
    await settings({ subscriptionV2raytunRouting: 'direct' });
    expect(await names()).toEqual([...never, 'routing'].sort());
    await settings({ subscriptionV2raytunRouting: null });
    expect(await names()).toEqual(never);
    await prisma.appSetting.update({ where: { key: 'subscriptionV2raytunRouting' }, data: { value: 'yes' } });
    await settings({ brandName: 'x' });
    expect((await fetchSub(`/sub/${t}`)).headers['routing']).toBeUndefined();
    expect((await api('PUT', '/api/settings', { subscriptionV2raytunRouting: 'proxy' })).statusCode).toBe(400);
  });

  it('lists that do not fit: the links without the header, and one warning', async () => {
    const t = await user();
    const long = Array.from({ length: 500 }, (_, i) => `very-long-operator-domain-name-${i}.example.com`);
    await settings({ subscriptionV2raytunRouting: 'direct', subscriptionCustomDomainLists: { direct: long, proxy: [], block: [] } });
    for (let i = 0; i < 2; i++) {
      const res = await fetchSub(`/sub/${t}`);
      expect(res.statusCode).toBe(200);
      expect(res.headers['routing']).toBeUndefined();
    }
    expect(warned).toEqual(['too big']);
  });

  it('a builder that throws does not fail the subscription', async () => {
    const t = await user();
    await settings({ subscriptionV2raytunRouting: 'direct' });
    broken.on = true;
    const res = await fetchSub(`/sub/${t}`);
    expect(res.statusCode).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    expect(res.headers['routing']).toBeUndefined();
  });
});
