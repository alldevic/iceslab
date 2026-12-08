import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';
import { applyInboundsRequestForNode } from '../inbounds/inbounds.queue.js';
import { getChainForNode } from './cascade.service.js';
import { LinkCamouflageSchema } from './cascade.schemas.js';
import { destFlight } from '../test-connect/test-connect.service.js';
import type { ServerFlight } from '../test-connect/reality-dest-flight.js';

vi.mock('../test-connect/test-connect.service.js', async (orig) => ({
  ...(await orig<typeof import('../test-connect/test-connect.service.js')>()),
  destFlight: vi.fn(),
}));

/**
 * 23.1. A save that changes nothing changes nothing: not the link rows, not the
 * chain either end renders. The REALITY target of a live leg moves only when
 * the operator sets the cascade's `linkCamouflage`, and a target the listener
 * cannot relay is refused before anything is written.
 *
 * The fixture is the production shape: entry + exit, one direction, a vless
 * leg on 24000 whose stored target is www.cloudflare.com (the old fork's
 * constant, copied as is by the move).
 */
let app: FastifyInstance;
let token: string;
let seq = 0;

const OLD = 'www.cloudflare.com';
const auth = () => ({ authorization: `Bearer ${token}` });

/** A first flight a listener can relay (apple-like), and one it cannot (E23). */
const flight = (largest: number): { flight: ServerFlight } => ({
  flight: {
    serverHello: { version: 0x0304, group: 0x1d, shareLen: 32, cipher: 0x1301, retry: false },
    helloLength: 122,
    records: [{ type: 23, length: largest }],
  },
});

beforeEach(async () => {
  app = await buildApp();
  await cleanDatabase();
  token = await registerAndLogin(app);
  seq = 0;
  vi.mocked(destFlight).mockReset();
  vi.mocked(destFlight).mockResolvedValue(flight(4738));
});

afterEach(async () => {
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
    payload: { name, address: `cam-${seq}.test`, protocol: 'xray' },
  });
  expect(res.statusCode, res.body).toBe(201);
  return JSON.parse(res.body).id as string;
}

type Dto = {
  id: string;
  linkCamouflage: { serverName: string; dest?: string } | null;
  linkCamouflageDefault: string;
  linkTargets: { fromNodeId: string; toNodeId: string; directionTag: number; serverName: string; dest: string }[];
  directions: { id: string; countryCode: string; nodeIds: string[] }[];
};

async function create(entry: string, exits: string[], extra: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/cascades',
    headers: auth(),
    payload: {
      name: 'ru-d1',
      enabled: true,
      positions: [{ position: 0, nodeIds: [entry], entryProtocol: 'xray', linkProtocol: 'vless' }],
      directions: exits.map((n, i) => ({ countryCode: i === 0 ? 'NL' : 'SE', nodeIds: [n] })),
      ...extra,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return JSON.parse(res.body) as Dto;
}

/** What the screen sends on every save: the topology it was given, and more. */
function put(c: Dto, entry: string, exits: string[], extra: Record<string, unknown> = {}) {
  return app.inject({
    method: 'PUT',
    url: `/api/cascades/${c.id}`,
    headers: auth(),
    payload: {
      positions: [{ position: 0, nodeIds: [entry], entryProtocol: 'xray', linkProtocol: 'vless' }],
      directions: exits.map((n, i) => ({
        id: c.directions[i]?.id,
        countryCode: i === 0 ? 'NL' : 'SE',
        nodeIds: [n],
      })),
      ...extra,
    },
  });
}

const rows = () =>
  prisma.cascadeLink.findMany({
    orderBy: [{ toNodeId: 'asc' }, { directionTag: 'asc' }],
    select: { id: true, toNodeId: true, directionTag: true, protocol: true, port: true, config: true },
  });

type Reality = { privateKey: string; publicKey: string; shortId: string; serverName: string; dest: string };

/** Put the production target on every stored vless leg, as the move leaves it. */
async function stampOld() {
  for (const r of await rows()) {
    const config = r.config as { reality: Reality };
    await prisma.cascadeLink.update({
      where: { id: r.id },
      data: { config: { ...config, reality: { ...config.reality, serverName: OLD, dest: `${OLD}:443` } } },
    });
  }
}

/** Both ends of the chain as the panel would push them, as bytes. */
async function pushed(...nodes: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const n of nodes) {
    out.push(JSON.stringify(await getChainForNode(n)));
    out.push(JSON.stringify(await applyInboundsRequestForNode(n)));
  }
  return out;
}

describe('a save that changes nothing (production shape)', () => {
  it('leaves the leg row, its target and both ends of the chain as they were', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl]);
    await stampOld();

    const before = await rows();
    const chain = await pushed(entry, nl);
    expect(before).toHaveLength(1);
    expect(chain[0]).toContain(OLD);
    expect(chain[2]).toContain(OLD);

    // The screen sends the topology and the unchanged setting on every save.
    for (const extra of [{}, { linkCamouflage: null }]) {
      const res = await put(c, entry, [nl], extra);
      expect(res.statusCode, res.body).toBe(200);
      // Byte for byte, row id included: the row is not re-created.
      expect(await rows()).toEqual(before);
      expect(await pushed(entry, nl)).toEqual(chain);
    }
    expect(destFlight).not.toHaveBeenCalled();
  });

  it('is not changed by the column itself: null, or a target no leg holds', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl]);
    await stampOld();
    const chain = await pushed(entry, nl);

    await prisma.cascade.update({ where: { id: c.id }, data: { linkCamouflage: { serverName: 'www.samsung.com' } } });
    expect(await pushed(entry, nl)).toEqual(chain);
    // ... and a save that repeats the stored setting moves nothing either.
    const before = await rows();
    const res = await put(c, entry, [nl], { linkCamouflage: { serverName: 'www.samsung.com' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(await rows()).toEqual(before);
    expect(await pushed(entry, nl)).toEqual(chain);
    expect(destFlight).not.toHaveBeenCalled();
  });

  it('shows the target each vless leg holds, and the default', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl]);
    await stampOld();
    const res = await app.inject({ method: 'GET', url: `/api/cascades/${c.id}`, headers: auth() });
    const dto = JSON.parse(res.body) as Dto;
    expect(dto.linkCamouflage).toBeNull();
    expect(dto.linkCamouflageDefault).toBe('www.apple.com');
    expect(dto.linkTargets).toEqual([
      { fromNodeId: entry, toNodeId: nl, directionTag: 1, serverName: OLD, dest: `${OLD}:443` },
    ]);
    expect(res.body).not.toContain('privateKey');
  });
});

describe('the operator changes the target', () => {
  it('moves the stored leg in place: same row, keys and short id, new target', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl]);
    await stampOld();
    const [before] = await rows();
    const was = (before!.config as { reality: Reality }).reality;

    const res = await put(c, entry, [nl], { linkCamouflage: { serverName: 'www.samsung.com' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(destFlight).toHaveBeenCalledWith('www.samsung.com', 443, 'www.samsung.com');
    expect(JSON.parse(res.body).linkCamouflage).toEqual({ serverName: 'www.samsung.com' });

    const [after] = await rows();
    expect(after!.id).toBe(before!.id);
    expect((after!.config as { reality: Reality }).reality).toEqual({
      ...was,
      serverName: 'www.samsung.com',
      dest: 'www.samsung.com:443',
    });
    expect(JSON.stringify(await getChainForNode(nl))).toContain('www.samsung.com');
  });

  it('moves it with the setting alone, no topology in the request', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl]);
    await stampOld();
    const res = await app.inject({
      method: 'PUT',
      url: `/api/cascades/${c.id}`,
      headers: auth(),
      payload: { linkCamouflage: { serverName: 'www.samsung.com', dest: 'www.samsung.com:8443' } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(((await rows())[0]!.config as { reality: Reality }).reality.dest).toBe('www.samsung.com:8443');
    expect(destFlight).toHaveBeenCalledWith('www.samsung.com', 8443, 'www.samsung.com');
  });

  it('refuses a target whose record is over the limit, with the size, and writes nothing', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl]);
    await stampOld();
    const before = await rows();
    vi.mocked(destFlight).mockResolvedValue(flight(8273));

    const res = await put(c, entry, [nl], { name: 'renamed', linkCamouflage: { serverName: 'www.microsoft.com' } });
    expect(res.statusCode, res.body).toBe(409);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      error: 'LINK_CAMOUFLAGE_REFUSED',
      serverName: 'www.microsoft.com',
      largest: 8273,
      limit: 8192,
      reasonCode: 'RECORD_TOO_LARGE',
      reasonArg: 8273,
    });
    expect(body.suggestions).toContain('www.apple.com');
    expect(body.message).toContain('8273');
    expect(await rows()).toEqual(before);
    const row = await prisma.cascade.findUniqueOrThrow({
      where: { id: c.id },
      select: { name: true, linkCamouflage: true },
    });
    expect(row).toEqual({ name: 'ru-d1', linkCamouflage: null });
  });

  it('does not lock the operator out when the panel cannot read the target', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl]);
    vi.mocked(destFlight).mockResolvedValue({ error: 'no answer within 5000ms' });
    expect((await put(c, entry, [nl], { linkCamouflage: { serverName: 'www.samsung.com' } })).statusCode).toBe(200);
  });

  it('clearing the setting leaves the legs where they are', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl], { linkCamouflage: { serverName: 'www.samsung.com' } });
    const before = await rows();
    expect((before[0]!.config as { reality: Reality }).reality.serverName).toBe('www.samsung.com');
    const res = await put(c, entry, [nl], { linkCamouflage: null });
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).linkCamouflage).toBeNull();
    expect(await rows()).toEqual(before);
  });

  it('rejects a target that is not a host name', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl]);
    for (const serverName of ['x', 'a b.com', '1.2.3.4:80', 'https://www.apple.com']) {
      const res = await put(c, entry, [nl], { linkCamouflage: { serverName } });
      expect(res.statusCode, serverName).toBe(400);
    }
  });
});

describe('the dest of the target (24.6)', () => {
  const dests = (d: string) => LinkCamouflageSchema.safeParse({ serverName: 'www.samsung.com', dest: d });
  const codeOf = (d: string) => {
    const r = dests(d);
    return r.success ? null : r.error.issues.map((i) => i.message);
  };

  it('takes a name, an IPv4 and a bracketed IPv6, port 1..65535', () => {
    for (const d of ['www.samsung.com:443', 'a.b-c.example:8443', '1.2.3.4:1', '203.0.113.7:65535', '[::1]:443', '[2001:db8::7]:8443', 'localhost:443']) {
      expect(codeOf(d), d).toBeNull();
    }
    expect(dests('').success).toBe(true);
  });

  it('refuses port 0, a port over 65535 and a missing port, by code', () => {
    expect(codeOf('www.samsung.com:0')).toEqual(['LINK_DEST_PORT']);
    expect(codeOf('www.samsung.com:00')).toEqual(['LINK_DEST_PORT']);
    expect(codeOf('x.example:99999')).toEqual(['LINK_DEST_PORT']);
    expect(codeOf('x.example:65536')).toEqual(['LINK_DEST_PORT']);
    expect(codeOf('www.samsung.com')).toEqual(['LINK_DEST_FORMAT']);
    expect(codeOf('www.samsung.com:')).toEqual(['LINK_DEST_FORMAT']);
  });

  it('refuses a host that is neither a name nor an address, by code', () => {
    for (const d of ['-a.example:443', 'a..b:443', 'a_b.example:443', '999.1.1.1:443', '1.2.3:443', '[::1:443', '[zz]:443', '[1]:443', ':443', '[:::1]:443']) {
      expect(codeOf(d), d).toEqual([expect.stringMatching(/^LINK_DEST_(HOST|FORMAT)$/)]);
    }
    expect(LinkCamouflageSchema.safeParse({ serverName: 'x', dest: 'a.example:443' }).error?.issues[0]?.message).toBe('LINK_SERVER_NAME');
  });

  it('an API save with a bad dest is 400 with the code at linkCamouflage.dest and writes nothing', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const c = await create(entry, [nl]);
    for (const [dest, code] of [['www.samsung.com:0', 'LINK_DEST_PORT'], ['x.example:99999', 'LINK_DEST_PORT'], ['x.example', 'LINK_DEST_FORMAT']] as const) {
      const res = await put(c, entry, [nl], { linkCamouflage: { serverName: 'www.samsung.com', dest } });
      expect(res.statusCode, dest).toBe(400);
      const issue = JSON.parse(res.body).issues[0];
      expect(issue.path).toEqual(['linkCamouflage', 'dest']);
      expect(issue.message).toBe(code);
    }
    expect(destFlight).not.toHaveBeenCalled();
  });
});

describe('a new leg', () => {
  it('takes the default, and the stored leg keeps its own target', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const se = await makeNode('se-exit');
    const c = await create(entry, [nl]);
    await stampOld();
    const [old] = await rows();

    // A second direction lands on another node: a new key, so the setting.
    const res = await put(c, entry, [nl, se], { linkCamouflage: null });
    expect(res.statusCode, res.body).toBe(200);
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all.find((r) => r.id === old!.id)).toEqual(old);
    const fresh = all.find((r) => r.id !== old!.id)!;
    expect((fresh.config as { reality: Reality }).reality.serverName).toBe('www.apple.com');
  });

  it('takes the cascade setting when one is made', async () => {
    const entry = await makeNode('ru-entry');
    const nl = await makeNode('nl-exit');
    const se = await makeNode('se-exit');
    const c = await create(entry, [nl], { linkCamouflage: { serverName: 'www.samsung.com' } });
    expect(((await rows())[0]!.config as { reality: Reality }).reality).toMatchObject({
      serverName: 'www.samsung.com',
      dest: 'www.samsung.com:443',
    });
    const res = await put(c, entry, [nl, se]);
    expect(res.statusCode, res.body).toBe(200);
    for (const r of await rows()) expect((r.config as { reality: Reality }).reality.serverName).toBe('www.samsung.com');
  });
});

describe('the push-time repair of a plain vless leg', () => {
  it('mints with the cascade setting when there is one, else the default', async () => {
    const { giveRealityToPlainVless } = await import('./cascade.config.js');
    const plain = { protocol: 'vless' as const, port: 24000, uuid: '00000000-0000-4000-8000-000000000001' };
    const pick = (out: ReturnType<typeof giveRealityToPlainVless>) =>
      (out![0] as { reality: Reality }).reality;
    expect(pick(giveRealityToPlainVless([{ to: 'a', cred: plain }]))).toMatchObject({ serverName: 'www.apple.com' });
    expect(
      pick(giveRealityToPlainVless([{ to: 'a', cred: plain }], { serverName: 'www.samsung.com' })),
    ).toMatchObject({ serverName: 'www.samsung.com', dest: 'www.samsung.com:443' });
  });
});
