import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { bigGeositeLayout, writeBigGeosite, type BigGeosite } from '../../../tests/helpers/geo-big.js';

/**
 * 22.1: a geosite.dat the size of runetfreedom's (91 MB; 130 MB here) is read,
 * stored, laid out and turned into rule-sets by a process whose heap is
 * 128-192 MB. Each case is a child `node --max-old-space-size=N`, so a miss is
 * the real thing: the child dies of OOM and the case fails with its stderr.
 *
 * Generating a file takes about a second (tests/helpers/geo-big.ts); the whole
 * file about 40 s. GEO_MEMORY_TESTS=0 leaves it out.
 */
const run = process.env.GEO_MEMORY_TESTS === '0' ? describe.skip : describe;

const CHILD = resolve(fileURLToPath(import.meta.url), '../../../../tests/helpers/geo-big-child.ts');
const TSX = resolve(fileURLToPath(import.meta.url), '../../../../node_modules/tsx/dist/loader.mjs');

function child(heapMB: number, args: string[]): Promise<Record<string, unknown>> {
  return new Promise((ok, fail) => {
    const p = spawn(process.execPath, ['--expose-gc', `--max-old-space-size=${heapMB}`, '--import', TSX, CHILD, ...args], {
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      if (code !== 0) return fail(new Error(`child exited ${code} under ${heapMB} MB:\n${err.slice(0, 1500)}`));
      ok(JSON.parse(out.trim().split('\n').at(-1)!));
    });
  });
}

const sha256File = (path: string) =>
  new Promise<string>((ok, fail) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (d) => h.update(d)).on('error', fail).on('end', () => ok(h.digest('hex')));
  });

let dir: string;
let big: BigGeosite;
let hundred: BigGeosite;

run('a geo file of 100-130 MB under a small heap', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'iceslab-geo-big-'));
    big = writeBigGeosite(join(dir, 'big.dat'), bigGeositeLayout(130 * 1048576));
    hundred = writeBigGeosite(join(dir, 'hundred.dat'), bigGeositeLayout(100 * 1048576));
  });
  beforeEach(async () => {
    await cleanDatabase();
  });
  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await prisma.$disconnect();
    await closeRedis();
  });

  it('the file is the size the test says', () => {
    expect(big.bytes).toBeGreaterThan(130 * 1000 * 1000);
    expect(hundred.bytes).toBeGreaterThan(100 * 1000 * 1000);
  });

  it('parsing adds under 32 MB of heap (192 MB heap)', async () => {
    const r = await child(192, ['parse', big.path]);
    expect(r.afterGcMB as number).toBeLessThan(32);
    expect(r.tags).toBe(102);
  }, 120_000);

  it('an ext: category over the limit is refused from the index, under 16 MB (192 MB heap)', async () => {
    const r = await child(192, ['ext', big.path, 'mid']);
    expect(r.refusedAt).toBe(1_640_000);
    expect(r.afterRefusalMB as number).toBeLessThan(16);
  }, 120_000);

  it('the rule-set of a 1.6 million domain tag is built in budget, the one over the budget refused with the reason (192 MB heap)', async () => {
    const mid = await child(192, ['ruleset', big.path, 'mid', '160']);
    expect(mid.refused).toBeNull();
    expect(mid.bytes as number).toBeGreaterThan(80 * 1048576);
    expect(mid.peakHeapMB as number).toBeLessThan(64);
    const huge = await child(192, ['ruleset', big.path, 'big', '100']);
    expect(huge.bytes).toBeNull();
    expect(huge.refused).toMatch(/would be about \d+ MB, over the 100 MB the panel builds \(GEO_CACHE_MAX_MB\)/);
  }, 120_000);

  it('readGeoBlob reads a 130 MB bytea in a 128 MB heap', async () => {
    const sha = randomBytes(32).toString('hex');
    const size = 130 * 1048576;
    // Made inside Postgres: nothing of it passes through this process.
    await prisma.$executeRaw(
      Prisma.sql`INSERT INTO geo_blobs (sha256, data, size_bytes) VALUES (${sha}, convert_to(repeat('ab', ${size / 2}::int), 'UTF8'), ${size})`,
    );
    const r = await child(128, ['blob', sha]);
    expect(r.bytes).toBe(size);
    expect(r.first).toBe(0x61);
    expect(r.peakHeapMB as number).toBeLessThan(96); // the hex string of one 8 MB part and its copies, not the file
  }, 120_000);

  it('a url set of 100 MB reaches verified, and five parallel layOutGeo lay it out (192 MB heap)', async () => {
    const sha = await sha256File(hundred.path);
    const fetched = await child(192, ['url', hundred.path, sha]);
    expect(fetched).toMatchObject({ status: 'verified', error: null });
    const blob = await prisma.geoBlob.findUniqueOrThrow({ where: { sha256: sha }, select: { sizeBytes: true } });
    expect(blob.sizeBytes).toBe(hundred.bytes);
    // Written in parts: the bytes in the table are the file's, not a prefix.
    const [row] = await prisma.$queryRaw<{ n: number }[]>`SELECT octet_length(data) AS n FROM geo_blobs WHERE sha256 = ${sha}`;
    expect(Number(row!.n)).toBe(hundred.bytes);

    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await prisma.nodePolicy.create({
        data: { name: `p${i}`, rules: { create: [{ position: 0, matchDomain: ['ext:big:small3'], matchIp: [], matchProtocol: [], actionKind: 'block' }] } },
        select: { id: true },
      });
      const n = await prisma.node.create({
        data: { name: `n${i}`, address: `n${i}.example.com:1337`, protocol: 'xray', heartbeatSecret: randomBytes(32), policyId: p.id },
        select: { id: true },
      });
      ids.push(n.id);
    }
    const laid = await child(192, ['lay', ...ids]);
    expect(laid.nodes).toBe(5);
    expect(laid.files).toEqual([1, 1, 1, 1, 1]);
    expect(laid.sentMB as number).toBeGreaterThan(5 * 90);
  }, 180_000);
});
