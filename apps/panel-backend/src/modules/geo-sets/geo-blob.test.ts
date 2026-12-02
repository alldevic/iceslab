import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { GEO_BLOB_PART_BYTES, readGeoBlob, writeGeoBlob } from './geo-blob.js';
import { geoFileBySha, geoPublicBytes, geoPublicCacheStats, resetGeoPublicCache } from './geo-public-cache.js';

/** 22.1: the bytes of a file go in and out of `geo_blobs` in parts and come back whole. */
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

beforeEach(async () => {
  await cleanDatabase();
  await prisma.geoBlob.deleteMany();
  resetGeoPublicCache();
});
afterAll(async () => {
  await prisma.$disconnect();
  await closeRedis();
});

describe('writeGeoBlob / readGeoBlob', () => {
  it.each([
    ['empty-ish', 1],
    ['under one part', 1000],
    ['exactly one part', GEO_BLOB_PART_BYTES],
    ['one part and a byte', GEO_BLOB_PART_BYTES + 1],
    ['three parts, a short last one', GEO_BLOB_PART_BYTES * 2 + 12345],
  ])('%s: the same bytes come back, one row', async (_n, size) => {
    const data = randomBytes(size);
    await writeGeoBlob(sha(data), data);
    const back = await readGeoBlob(sha(data));
    expect(back!.equals(data)).toBe(true);
    const row = await prisma.geoBlob.findUniqueOrThrow({ where: { sha256: sha(data) }, select: { sizeBytes: true } });
    expect(row.sizeBytes).toBe(size);
  });

  it('a second write of the same bytes is a no-op, also when two run at once', async () => {
    const data = randomBytes(GEO_BLOB_PART_BYTES + 777);
    await Promise.all([writeGeoBlob(sha(data), data), writeGeoBlob(sha(data), data), writeGeoBlob(sha(data), data)]);
    expect(await prisma.geoBlob.count()).toBe(1);
    expect((await readGeoBlob(sha(data)))!.equals(data)).toBe(true);
  });

  it('a failed write leaves no row: a reader never sees half a file', async () => {
    const data = randomBytes(GEO_BLOB_PART_BYTES + 5);
    // A size past INTEGER makes the INSERT of the first part fail.
    const bad = { byteLength: 2 ** 31, buffer: data.buffer, byteOffset: data.byteOffset } as unknown as Uint8Array;
    await expect(writeGeoBlob('f'.repeat(64), bad)).rejects.toThrow();
    expect(await prisma.geoBlob.count()).toBe(0);
  });

  it('a blob nobody stored is null', async () => {
    expect(await readGeoBlob('0'.repeat(64))).toBeNull();
    expect(await geoPublicBytes('0'.repeat(64))).toBeNull();
  });
});

describe('the one cache of geo files', () => {
  async function store(size: number) {
    const data = randomBytes(size);
    await writeGeoBlob(sha(data), data);
    return sha(data);
  }

  it('concurrent misses share one read, and later ones are hits on the same entry', async () => {
    const s = await store(50_000);
    const [a, b, c] = await Promise.all([geoFileBySha(s), geoFileBySha(s), geoPublicBytes(s)]);
    expect(a).toBe(b);
    expect(c).toBe(a!.buf);
    expect(await geoFileBySha(s)).toBe(a);
    expect(geoPublicCacheStats()).toEqual({ files: 1, bytes: 50_000 });
  });
});

describe('the budget of the cache (GEO_CACHE_MAX_MB)', () => {
  it('keeps what fits, drops the least recently used, and serves a file over the budget without keeping it', async () => {
    vi.stubEnv('GEO_CACHE_MAX_MB', '1');
    vi.resetModules();
    const cache = await import('./geo-public-cache.js');
    const blob = await import('./geo-blob.js');
    const put = async (size: number) => {
      const d = randomBytes(size);
      await blob.writeGeoBlob(sha(d), d);
      return sha(d);
    };
    const a = await put(400_000);
    const b = await put(400_000);
    const c = await put(400_000);
    const huge = await put(1_200_000);
    await cache.geoPublicBytes(a);
    await cache.geoPublicBytes(b);
    await cache.geoPublicBytes(a); // a is the more recent now
    await cache.geoPublicBytes(c); // 1.2 MB > 1 MiB: b, the least recently used, goes
    expect(cache.geoPublicCacheStats()).toEqual({ files: 2, bytes: 800_000 });
    expect((await cache.geoPublicBytes(huge))!.length).toBe(1_200_000);
    expect(cache.geoPublicCacheStats()).toEqual({ files: 2, bytes: 800_000 });
    vi.unstubAllEnvs();
    vi.resetModules();
  });
});
