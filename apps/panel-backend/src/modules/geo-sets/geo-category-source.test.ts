import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.stubEnv('SUBSCRIPTION_XRAY_GEO_INLINE', 'true');
vi.stubEnv('GEO_SELF_HOST', 'true');

const { buildApp } = await import('../../app.js');
const { prisma } = await import('../../prisma.js');
const { closeRedis } = await import('../../lib/infra/redis.js');
const { cleanDatabase } = await import('../../../tests/helpers/db.js');
const { registerAndLogin } = await import('../../../tests/helpers/auth.js');
const { FULL, ROOT, cidr, datFile, domain, geoip, site } = await import('../../../tests/helpers/geo-dat.js');
const { ingestGeoFile } = await import('./geo-sets.store.js');
const { resetServedTagMemo, selfHostedGeo } = await import('./geo-self-host.js');
const { presetGeoInline, resetPresetGeoInlineMemo } = await import('./geo-preset-inline.js');
const { collectGeoUses, chainRuleSetFileName } = await import('./geo-refs.js');
const { chainTagsFor, nodeGeoFor } = await import('./geo-push.js');
const { DEFAULT_CATEGORY_SOURCE, parseCategorySource, rewriteDnsGeo, rewriteGeoEntries, rewriteGeoEntry } = await import('./geo-category-source.js');
const { applyInboundsRequestForNode } = await import('../inbounds/inbounds.queue.js');
const { buildXrayJson } = await import('../subscription/formats/xrayjson.js');
const { singboxDeviceRoute, clashCanUsePanelGeo } = await import('../subscription/subscription.device-rules.js');
const { buildClashYaml } = await import('../subscription/formats/clash.js');
const { BUILTIN_PRESET_RULES } = await import('../routing-presets/routing-presets.builtins.js');

/**
 * Milestone 22.2: the sets `geosite:` and `geoip:` mean. The built-in ones
 * (v2fly) until the operator picks others (runetfreedom as url sets); the
 * built-in source is the identity, which the rest of the suite holds.
 */
let app: FastifyInstance;
let token: string;
let seq = 0;

beforeEach(async () => {
  vi.stubEnv('SINGBOX_BIN', process.execPath);
  app = await buildApp();
  await cleanDatabase();
  token = await registerAndLogin(app);
  seq = 0;
  resetServedTagMemo();
  resetPresetGeoInlineMemo();
});
afterEach(async () => {
  await app.close();
});
afterAll(async () => {
  await prisma.$disconnect();
  await closeRedis();
});

const auth = () => ({ authorization: `Bearer ${token}` });

async function setOf(name: string, kind: 'geosite' | 'geoip', bytes: Uint8Array, sourceType: 'builtin' | 'url' = 'url') {
  const s = await prisma.geoSet.create({
    data: { name, kind, sourceType, ...(sourceType === 'url' ? { url: `https://example.test/${name}.dat`, sha256Source: 'sidecar' } : {}) },
    select: { id: true },
  });
  const out = await ingestGeoFile(s.id, { bytes });
  if (out.status !== 'verified') throw new Error('fixture');
  return s.id;
}

const V2FLY_SITE = datFile(
  site('CATEGORY-ADS-ALL', domain(ROOT, 'ads.example.com')),
  site('CATEGORY-RU', domain(ROOT, 'yandex.ru')),
  site('CATEGORY-GOV-RU', domain(ROOT, 'gosuslugi.ru')),
  site('CN', domain(ROOT, 'baidu.com')),
  site('YOUTUBE', domain(ROOT, 'youtube.com')),
);
const PRIVATE = [cidr([10, 0, 0, 0], 8)];
const V2FLY_IP = datFile(geoip('RU', cidr([5, 3, 0, 0], 16)), geoip('CN', cidr([1, 0, 1, 0], 24)), geoip('PRIVATE', ...PRIVATE));
// runetfreedom's geoip:ru holds the DDoS-Guard network v2fly's does not.
const RF_SITE = datFile(
  site('CATEGORY-ADS-ALL', domain(ROOT, 'ads.example.com')),
  site('CATEGORY-RU', domain(ROOT, 'yandex.ru'), domain(FULL, 'senkuro.me')),
  site('CATEGORY-GOV-RU', domain(ROOT, 'gosuslugi.ru')),
  site('CN', domain(ROOT, 'baidu.com')),
);
const RF_IP = datFile(
  geoip('RU', cidr([5, 3, 0, 0], 16), cidr([185, 178, 208, 0], 24)),
  geoip('CN', cidr([1, 0, 1, 0], 24)),
  geoip('PRIVATE', ...PRIVATE),
);

async function builtins() {
  await setOf('geosite', 'geosite', V2FLY_SITE, 'builtin');
  await setOf('geoip', 'geoip', V2FLY_IP, 'builtin');
}
async function runetfreedom() {
  return { site: await setOf('rf-geosite', 'geosite', RF_SITE), ip: await setOf('rf-geoip', 'geoip', RF_IP) };
}
async function chooseSource(geosite = 'rf-geosite', geoip_ = 'rf-geoip') {
  await prisma.appSetting.upsert({
    where: { key: 'geoCategorySource' },
    create: { key: 'geoCategorySource', value: { geosite, geoip: geoip_ } },
    update: { value: { geosite, geoip: geoip_ } },
  });
}
const putSettings = (payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: '/api/settings', headers: auth(), payload });

async function makeNode(name = 'cat-node'): Promise<string> {
  seq += 1;
  const res = await app.inject({ method: 'POST', url: '/api/nodes', headers: auth(), payload: { name: `${name}-${seq}`, address: `${name}-${seq}.test`, protocol: 'xray' } });
  expect(res.statusCode, res.body).toBe(201);
  return JSON.parse(res.body).id as string;
}
async function policyOn(nodeId: string, match: Record<string, unknown>): Promise<string> {
  seq += 1;
  const res = await app.inject({
    method: 'POST',
    url: '/api/node-policies',
    headers: auth(),
    payload: { name: `cat-policy-${seq}`, rules: [{ match, action: { kind: 'direct' } }] },
  });
  expect(res.statusCode, res.body).toBe(201);
  const id = JSON.parse(res.body).id as string;
  const at = await app.inject({ method: 'PUT', url: `/api/nodes/${nodeId}`, headers: auth(), payload: { policyId: id } });
  expect(at.statusCode, at.body).toBe(200);
  return id;
}

describe('the reading of a bare geosite:/geoip:', () => {
  const rf = { geosite: 'rf-geosite', geoip: 'rf-geoip' };
  it('the built-in source changes nothing: the same entries, the same array contents', () => {
    expect(rewriteGeoEntry('geoip:ru', DEFAULT_CATEGORY_SOURCE)).toBe('geoip:ru');
    expect(rewriteGeoEntries(['geosite:cn', 'domain:x.ru', 'ext:mine:y'], DEFAULT_CATEGORY_SOURCE)).toEqual(['geosite:cn', 'domain:x.ru', 'ext:mine:y']);
    const dns = { servers: [{ address: '1.1.1.1', domains: ['geosite:cn'] }] };
    expect(rewriteDnsGeo(dns, DEFAULT_CATEGORY_SOURCE)).toBe(dns);
  });

  it('a chosen source draws the bare ones as ext: of its set, the rest as written', () => {
    expect(rewriteGeoEntry('geosite:category-ru', rf)).toBe('ext:rf-geosite:category-ru');
    expect(rewriteGeoEntry('geoip:ru', rf)).toBe('ext:rf-geoip:ru');
    expect(rewriteGeoEntry('geoip:ru', rf, true)).toBe('ext-ip:rf-geoip:ru');
    expect(rewriteGeoEntry('geosite:cn@ads', rf)).toBe('ext:rf-geosite:cn@ads');
    expect(rewriteGeoEntries(['domain:x.ru', 'ext:mine:y', '1.2.3.0/24'], rf)).toEqual(['domain:x.ru', 'ext:mine:y', '1.2.3.0/24']);
    // Each half on its own.
    expect(rewriteGeoEntry('geosite:cn', { geosite: 'geosite', geoip: 'rf-geoip' })).toBe('geosite:cn');
    expect(rewriteGeoEntry('geoip:cn', { geosite: 'rf-geosite', geoip: 'geoip' })).toBe('geoip:cn');
  });

  it('a damaged setting reads as the built-in sets', () => {
    expect(parseCategorySource(null)).toEqual(DEFAULT_CATEGORY_SOURCE);
    expect(parseCategorySource({ geosite: 'rf-geosite' })).toEqual({ geosite: 'rf-geosite', geoip: 'geoip' });
    expect(parseCategorySource({ geosite: '../x', geoip: 5 })).toEqual(DEFAULT_CATEGORY_SOURCE);
  });
});

describe('PUT /api/settings geoCategorySource', () => {
  it('saves a source whose sets exist, are of the kind, verified, with every tag; the screen reads it back', async () => {
    await builtins();
    await runetfreedom();
    const res = await putSettings({ geoCategorySource: { geosite: 'rf-geosite', geoip: 'rf-geoip' } });
    expect(res.statusCode, res.body).toBe(200);
    const got = await app.inject({ method: 'GET', url: '/api/settings', headers: auth() });
    expect(JSON.parse(got.body).geoCategorySource).toEqual({ geosite: 'rf-geosite', geoip: 'rf-geoip' });
  });

  it('409 names what is wrong: no such set, the other kind, no verified version', async () => {
    await builtins();
    await setOf('rf-geoip', 'geoip', RF_IP);
    await prisma.geoSet.create({ data: { name: 'fresh', kind: 'geosite', sourceType: 'url', url: 'https://example.test/f.dat', sha256Source: 'sidecar' } });
    const res = await putSettings({ geoCategorySource: { geosite: 'nope', geoip: 'rf-geoip' } });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'GEO_CATEGORY_SOURCE_INVALID', problems: [{ kind: 'geosite', set: 'nope', code: 'missing' }] });
    const kind = await putSettings({ geoCategorySource: { geosite: 'rf-geoip', geoip: 'rf-geoip' } });
    expect(kind.statusCode).toBe(409);
    expect(JSON.parse(kind.body).problems[0]).toMatchObject({ code: 'kind', set: 'rf-geoip' });
    const fresh = await putSettings({ geoCategorySource: { geosite: 'fresh', geoip: 'rf-geoip' } });
    expect(fresh.statusCode).toBe(409);
    expect(JSON.parse(fresh.body).problems[0]).toMatchObject({ code: 'not-verified', set: 'fresh' });
    expect(await prisma.appSetting.findUnique({ where: { key: 'geoCategorySource' } })).toBeNull();
  });

  it('409 lists the tags the set lacks: the presets\' and every bare one the rules name', async () => {
    await builtins();
    // No category-gov-ru, no cn, and no `youtube` which a node policy names.
    await setOf('rf-geosite', 'geosite', datFile(site('CATEGORY-ADS-ALL', domain(ROOT, 'a.example')), site('CATEGORY-RU', domain(ROOT, 'yandex.ru'))));
    await setOf('rf-geoip', 'geoip', RF_IP);
    await policyOn(await makeNode(), { domain: ['geosite:youtube'] });
    const res = await putSettings({ geoCategorySource: { geosite: 'rf-geosite', geoip: 'rf-geoip' } });
    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.problems).toHaveLength(1);
    expect(body.problems[0]).toMatchObject({ kind: 'geosite', code: 'tags', tags: ['category-gov-ru', 'cn', 'youtube'] });
    expect(body.message).toContain('geosite:youtube');
  });

  it('going back to the built-in sets is never refused, and null does the same', async () => {
    await builtins();
    await runetfreedom();
    await chooseSource();
    expect((await putSettings({ geoCategorySource: { geosite: 'geosite', geoip: 'geoip' } })).statusCode).toBe(200);
    expect((await putSettings({ geoCategorySource: null })).statusCode).toBe(200);
  });

  it('the nodes that name a bare category are pushed with the new set pinned and laid out', async () => {
    await builtins();
    await runetfreedom();
    const node = await makeNode();
    await policyOn(node, { ip: ['geoip:ru'] });
    // The built-in geoip is what the node stands on.
    expect((await nodeGeoFor(node, { pinMissing: true }))!.files.map((f) => f.name)).toEqual(['geoip.dat']);
    expect((await putSettings({ geoCategorySource: { geosite: 'rf-geosite', geoip: 'rf-geoip' } })).statusCode).toBe(200);
    const intended = await nodeGeoFor(node, { pinMissing: true });
    expect(intended!.files.map((f) => f.name)).toEqual(['iceslab-rf-geoip.dat']);
    expect(await prisma.nodeGeoPin.count({ where: { nodeId: node, geoSet: { name: 'rf-geoip' } } })).toBe(1);
  });
});

describe('the set chosen as the source is protected', () => {
  it('cannot be deleted or renamed while chosen; the other set can; free again once switched back', async () => {
    await builtins();
    const ids = await runetfreedom();
    await chooseSource('rf-geosite', 'geoip');
    const del = await app.inject({ method: 'DELETE', url: `/api/geo-sets/${ids.site}`, headers: auth() });
    expect(del.statusCode).toBe(409);
    expect(JSON.parse(del.body)).toMatchObject({ error: 'GEO_SET_IN_USE', uses: [{ kind: 'category-source', id: 'geosite' }] });
    const ren = await app.inject({ method: 'PATCH', url: `/api/geo-sets/${ids.site}`, headers: auth(), payload: { name: 'rf2' } });
    expect(ren.statusCode, ren.body).toBe(409);
    expect(JSON.parse(ren.body).error).toBe('GEO_SET_IN_USE');
    expect((await app.inject({ method: 'DELETE', url: `/api/geo-sets/${ids.ip}`, headers: auth() })).statusCode).toBe(204);
    await prisma.appSetting.delete({ where: { key: 'geoCategorySource' } });
    expect((await app.inject({ method: 'DELETE', url: `/api/geo-sets/${ids.site}`, headers: auth() })).statusCode).toBe(204);
  });
});

describe('the presets from the chosen set (B)', () => {
  it('ru-split inlines runetfreedom\'s geoip:ru, 185.178.208.0/24 included; the xray-json names no category', async () => {
    await builtins();
    await runetfreedom();
    expect((await presetGeoInline('ru-split'))!.cidrs.ru).toEqual(['5.3.0.0/16']);
    resetPresetGeoInlineMemo();
    await chooseSource();
    const inline = (await presetGeoInline('ru-split'))!;
    expect(inline.cidrs.ru).toEqual(['5.3.0.0/16', '185.178.208.0/24']);
    expect(inline.domains['category-ru']).toContain('full:senkuro.me');
    const doc = buildXrayJson(
      [{ protocol: 'xray', nodeName: 'eu', host: 'n.example.com', port: 443, uuid: '11111111-2222-3333-4444-555555555555', publicKey: 'k', shortId: 'ab', sni: 'x.com', flow: '', fingerprint: 'chrome', uri: 'vless://' }],
      { routingPreset: 'ru-split', presetGeoInline: inline },
    );
    expect(doc).toContain('185.178.208.0/24');
    expect(doc).not.toContain('geosite:');
    expect(doc).not.toMatch(/geoip:/);
  });

  it('switched back: the built-in lists again', async () => {
    await builtins();
    await runetfreedom();
    await chooseSource();
    expect((await presetGeoInline('ru-split'))!.cidrs.ru).toContain('185.178.208.0/24');
    await prisma.appSetting.delete({ where: { key: 'geoCategorySource' } });
    expect((await presetGeoInline('ru-split'))!.cidrs.ru).toEqual(['5.3.0.0/16']);
  });

  it('a chosen set that lacks a tag the preset names: no inlining, as a missing built-in one', async () => {
    await builtins();
    await setOf('rf-geosite', 'geosite', datFile(site('CATEGORY-RU', domain(ROOT, 'yandex.ru'))));
    await setOf('rf-geoip', 'geoip', RF_IP);
    await chooseSource();
    expect(await presetGeoInline('ru-split')).toBeNull();
  });

  const geoOf = async () => (await selfHostedGeo())!;
  const ruRules = BUILTIN_PRESET_RULES['ru-split'];

  it('self-host: sing-box rule-sets and the Clash geo files come from the chosen sets', async () => {
    await builtins();
    await runetfreedom();
    const before = await geoOf();
    expect(before.sources).toBeUndefined();
    const sbBefore = JSON.stringify(singboxDeviceRoute(ruRules, 'proxy', before).ruleSets);
    expect(sbBefore).toContain('/geoip-ru.srs');

    await chooseSource();
    const geo = await geoOf();
    expect(geo.sources).toEqual({ geosite: { name: 'rf-geosite', sourceType: 'url' }, geoip: { name: 'rf-geoip', sourceType: 'url' } });
    const sets = singboxDeviceRoute(ruRules, 'proxy', geo).ruleSets as { tag: string; url: string }[];
    const ru = sets.find((s) => s.tag === 'geoip-ru')!;
    // The client's tag is the same; the file is the chosen set's.
    expect(ru.url).toBe(`${geo.baseUrl}/iceslab-rf-geoip.ru.srs`);
    expect(sets.find((s) => s.tag === 'geosite-category-ru')!.url).toBe(`${geo.baseUrl}/iceslab-rf-geosite.category-ru.srs`);
    expect(clashCanUsePanelGeo(ruRules, geo)).toBe(true);
    const clash = buildClashYaml(
      [{ protocol: 'xray', nodeName: 'eu', host: 'n.example.com', port: 443, uuid: '11111111-2222-3333-4444-555555555555', publicKey: 'k', shortId: 'ab', sni: 'x.com', flow: '', fingerprint: 'chrome', uri: 'vless://' }],
      { routingPreset: 'ru-split', geo },
    );
    expect(clash).toContain(`  geosite: "${geo.baseUrl}/iceslab-rf-geosite.dat"`);
    expect(clash).toContain(`  geoip: "${geo.baseUrl}/iceslab-rf-geoip.dat"`);
  });

  it('the files the chosen set is served under are the ones the panel answers', async () => {
    await builtins();
    await runetfreedom();
    await chooseSource();
    const geo = await geoOf();
    const path = new URL(geo.baseUrl).pathname;
    expect((await app.inject({ method: 'GET', url: `${path}/iceslab-rf-geoip.dat` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `${path}/geoip.dat` })).statusCode).toBe(200);
  });
});

describe('the rules of nodes (C)', () => {
  it('a node policy geoip:ru goes to the node as ext: of the chosen set, which is pinned there; the built-in source sends it as written', async () => {
    await builtins();
    await runetfreedom();
    const node = await makeNode();
    await policyOn(node, { ip: ['geoip:ru', '10.0.0.0/8'], domain: ['geosite:youtube'] });
    expect((await applyInboundsRequestForNode(node))!.policy!.rules[0]!.match).toMatchObject({ ip: ['geoip:ru', '10.0.0.0/8'], domain: ['geosite:youtube'] });

    await chooseSource('geosite', 'rf-geoip');
    const req = await applyInboundsRequestForNode(node);
    expect(req!.policy!.rules[0]!.match).toMatchObject({ ip: ['ext:rf-geoip:ru', '10.0.0.0/8'], domain: ['geosite:youtube'] });
    const sites = await collectGeoUses();
    expect(sites.map((s) => s.ref.set).sort()).toEqual(['geosite', 'rf-geoip']);
    const geo = await nodeGeoFor(node, { pinMissing: true });
    expect(geo!.files.map((f) => f.name).sort()).toEqual(['geosite.dat', 'iceslab-rf-geoip.dat']);
    const pin = await prisma.nodeGeoPin.findFirstOrThrow({ where: { nodeId: node, geoSet: { name: 'rf-geoip' } }, include: { version: true } });
    expect(pin.version.sha256).toBe(geo!.files.find((f) => f.name === 'iceslab-rf-geoip.dat')!.sha256);
  });

  it('node DNS: bare references of the servers are drawn against the chosen sets', async () => {
    await builtins();
    await runetfreedom();
    const node = await makeNode();
    const dns = { servers: [{ address: '77.88.8.8', domains: ['geosite:category-ru'], expectIps: ['geoip:ru'], skipFallback: true }, { address: '8.8.8.8' }] };
    const up = await app.inject({ method: 'PUT', url: `/api/nodes/${node}`, headers: auth(), payload: { dns } });
    expect(up.statusCode, up.body).toBe(200);
    expect((await applyInboundsRequestForNode(node))!.dns!.servers[0]).toMatchObject({ domains: ['geosite:category-ru'], expectIps: ['geoip:ru'] });
    await chooseSource();
    expect((await applyInboundsRequestForNode(node))!.dns!.servers[0]).toMatchObject({ domains: ['ext:rf-geosite:category-ru'], expectIps: ['ext:rf-geoip:ru'] });
    expect((await collectGeoUses()).map((s) => s.ref.set).sort()).toEqual(['rf-geoip', 'rf-geosite']);
  });

  it('a cascade exit: its chain reads the rule-set of the chosen set (geoip:ru), and the route policy of the entry too', async () => {
    await builtins();
    await runetfreedom();
    const entry = await makeNode('entry');
    const exit = await makeNode('exit');
    const cas = await app.inject({
      method: 'POST',
      url: '/api/cascades',
      headers: auth(),
      payload: {
        name: 'cat-cascade',
        enabled: true,
        positions: [{ position: 0, nodeIds: [entry], entryProtocol: 'xray', linkProtocol: 'vless' }],
        directions: [{ countryCode: 'NL', nodeIds: [exit] }],
      },
    });
    expect(cas.statusCode, cas.body).toBe(201);
    const rp = await app.inject({
      method: 'POST',
      url: '/api/route-policies',
      headers: auth(),
      payload: { name: 'ru-direct', ordinal: 1, directDomains: ['geoip:ru', 'geosite:category-ru'], blockDomains: [] },
    });
    expect(rp.statusCode, rp.body).toBe(201);
    await policyOn(exit, { ip: ['geoip:ru'] });

    await chooseSource();
    const sites = await collectGeoUses();
    // The entry's chain names both tags, the exit's chain the geoip one.
    expect([...chainTagsFor(entry, sites)].sort()).toEqual([['rf-geoip', ['ru']], ['rf-geosite', ['category-ru']]]);
    expect([...chainTagsFor(exit, sites, true)]).toEqual([['rf-geoip', ['ru']]]);
    const files = (await nodeGeoFor(exit, { pinMissing: true }))!.files;
    expect(files.map((f) => f.name).sort()).toEqual(['iceslab-rf-geoip.dat', chainRuleSetFileName('rf-geoip', 'ru')].sort());
    const chain = (await applyInboundsRequestForNode(exit))!.chain as unknown;
    expect(JSON.stringify(chain)).toContain('iceslab-rf-geoip.ru.json');
    expect(JSON.stringify(chain)).not.toContain('iceslab-geoip.ru.json');
    // The entry's xray fragments name the files the sets are laid out as.
    const entryReq = JSON.stringify(await applyInboundsRequestForNode(entry));
    expect(entryReq).not.toContain('"geoip:ru"');
  });
});
