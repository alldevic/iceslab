import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';
import { DEFAULT_TEMPLATE_BODIES } from '../subscription-templates/templates.defaults.js';
import { invalidateTemplateCache } from '../subscription-templates/templates.service.js';
import { invalidateSrrCache } from '../srr/srr.service.js';

/**
 * m31.1: the form of the xray outbounds as the route picks it: `?outbounds=`,
 * then the template's `iceslab.outbounds`, else nested.
 */
const SEED = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../prisma/migrations/20261226100000_srr_v2rayng_2x_seed/migration.sql',
);

let app: FastifyInstance;
let token: string;

beforeEach(async () => {
  app = await buildApp();
  await cleanDatabase();
  invalidateTemplateCache();
  token = await registerAndLogin(app);
});
afterEach(async () => {
  await app.close();
});
afterAll(async () => {
  await prisma.$disconnect();
  await closeRedis();
});

const auth = () => ({ authorization: `Bearer ${token}` });
const post = async (url: string, payload: object) => {
  const res = await app.inject({ method: 'POST', url, headers: auth(), payload });
  expect(res.statusCode, `${url}: ${res.body}`).toBe(201);
  return JSON.parse(res.body) as { id: string; subscriptionToken: string };
};

async function subscriber(): Promise<string> {
  const node = await post('/api/nodes', { name: 'eu-1', address: 'eu1.test', protocol: 'xray' });
  const profile = await post('/api/profiles', {
    name: 'x',
    protocol: 'xray',
    config: {
      security: 'reality', realityDest: 'www.microsoft.com:443', realityServerNames: ['www.microsoft.com'],
      realityPrivateKey: 'k'.repeat(43), realityPublicKey: 'p'.repeat(43), realityShortIds: ['0123abcd'],
      subprotocol: 'vless', network: 'raw',
    },
  });
  await post('/api/bindings', { profileId: profile.id, nodeId: node.id, port: 443 });
  return (await post('/api/users', { username: 'alice' })).subscriptionToken;
}

/** The form of the first proxy outbound of the answer. */
async function form(t: string, query: string): Promise<'nested' | 'flat'> {
  const res = await app.inject({ method: 'GET', url: `/sub/${t}?${query}` });
  expect(res.statusCode, `${query}: ${res.body}`).toBe(200);
  const doc = JSON.parse(res.body) as unknown;
  const first = (Array.isArray(doc) ? doc[0] : doc) as { outbounds: { settings: Record<string, unknown> }[] };
  const settings = first.outbounds[0]!.settings;
  expect(res.body, query).not.toContain('iceslab');
  return settings.vnext === undefined && settings.address === 'eu1.test' ? 'flat' : 'nested';
}

describe('GET /sub/:token?outbounds=', () => {
  it('picks the form for xrayjson, xrayjson-array and xkeen; the address wins over the template', async () => {
    const t = await subscriber();
    for (const format of ['xrayjson', 'xrayjson-array', 'xkeen']) {
      expect(await form(t, `format=${format}`), format).toBe('nested');
      expect(await form(t, `format=${format}&outbounds=flat`), format).toBe('flat');
      expect(await form(t, `format=${format}&outbounds=nested`), format).toBe('nested');
    }
    for (const [type, format] of [['xray-json', 'xrayjson'], ['xray-json-array', 'xrayjson-array']] as const) {
      const body = { ...JSON.parse(DEFAULT_TEMPLATE_BODIES[type]), iceslab: { routing: 'preset', outbounds: 'flat' } };
      await post('/api/subscription-templates', { type, name: 'new cores', body: JSON.stringify(body) });
      const q = `format=${format}&template=new%20cores`;
      expect(await form(t, q), type).toBe('flat');
      expect(await form(t, `${q}&outbounds=nested`), type).toBe('nested');
    }
  });

  it('on a new panel v2rayNG 2.x gets flat outbounds and sniffing, by the seeded rule and template', async () => {
    // The seed migration asks for an empty panel: before the admin is made.
    await cleanDatabase();
    const sql = readFileSync(SEED, 'utf8').split('\n').filter((l) => !l.startsWith('--')).join('\n');
    for (const statement of sql.split(/;\s*\n/).filter((x) => x.trim())) await prisma.$executeRawUnsafe(statement);
    invalidateSrrCache();
    invalidateTemplateCache();
    token = await registerAndLogin(app);
    const t = await subscriber();
    const get = async (ua: string) =>
      (await app.inject({ method: 'GET', url: `/sub/${t}`, headers: { 'user-agent': ua } })).body;

    const [doc] = JSON.parse(await get('v2rayNG/2.4.9')) as [
      { inbounds: { sniffing?: unknown }[]; outbounds: { settings: Record<string, unknown> }[] },
    ];
    expect(doc.outbounds[0]!.settings.address).toBe('eu1.test');
    expect(doc.inbounds[0]!.sniffing).toEqual({ enabled: true, destOverride: ['http', 'tls', 'quic'] });
    expect(Buffer.from(await get('v2rayNG/1.9.30'), 'base64').toString()).toMatch(/^vless:\/\//);
  });

  it('changes nothing in the other formats', async () => {
    const t = await subscriber();
    const get = async (q: string) => (await app.inject({ method: 'GET', url: `/sub/${t}?${q}` })).body;
    for (const format of ['mihomo', 'singbox', 'plain']) {
      expect(await get(`format=${format}&outbounds=flat`), format).toBe(await get(`format=${format}`));
    }
  });
});
