import pg from 'pg';
import { config } from '../../config.js';

/**
 * The bytes of a geo file in `geo_blobs.data` (bytea), read and written in
 * parts, through a pool of its own (`pg`, two connections) and not Prisma.
 * Prisma hands a `bytea` over as a hex string (2N chars in the heap) and takes
 * one as a parameter in a form the heap keeps: measured, every 8 MB parameter
 * of `$executeRaw` stayed 21 MB in the heap past a full GC, so a 91 MB file
 * written in parts ended in OOM at 192 MB. `pg` takes a Buffer as it is and
 * returns one, and the file itself lives in one Buffer, outside the heap.
 */
const READ_SLOTS = 2;
let pool: pg.Pool | null = null;
const getPool = (): pg.Pool =>
  (pool ??= new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: 2,
    idleTimeoutMillis: 10_000,
    // A pool that holds the process open would keep the tests' workers alive.
    allowExitOnIdle: true,
  }));

/** The ceiling of one geo file in force (GEO_FILE_MAX_BYTES). */
export const geoFileMaxBytes = (): number => config.GEO_FILE_MAX_BYTES;

export const GEO_BLOB_PART_BYTES = 8 * 1024 * 1024;

/** At most this many files are read at once: each is a Buffer of its size plus
 *  a part in flight, and five parallel pushes name five files. */
let reading = 0;
const queue: (() => void)[] = [];

async function withReadSlot<T>(work: () => Promise<T>): Promise<T> {
  if (reading >= READ_SLOTS) await new Promise<void>((resolve) => queue.push(resolve));
  else reading++;
  try {
    return await work();
  } finally {
    const next = queue.shift();
    if (next) next();
    else reading--;
  }
}

/** The file's bytes, or null when no blob has this sha256. */
export function readGeoBlob(sha256: string): Promise<Buffer | null> {
  return withReadSlot(async () => {
    const db = getPool();
    const head = await db.query<{ size_bytes: number }>('SELECT size_bytes FROM geo_blobs WHERE sha256 = $1', [sha256]);
    if (head.rows.length === 0) return null;
    const size = head.rows[0]!.size_bytes;
    const out = Buffer.allocUnsafe(size);
    for (let off = 0; off < size; off += GEO_BLOB_PART_BYTES) {
      const len = Math.min(GEO_BLOB_PART_BYTES, size - off);
      // substring on bytea is 1-based.
      const res = await db.query<{ part: Buffer | null }>(
        'SELECT substring(data from $1::int for $2::int) AS part FROM geo_blobs WHERE sha256 = $3',
        [off + 1, len, sha256],
      );
      const part = res.rows[0]?.part;
      if (!part) {
        // Deleted under the read.
        if (res.rows.length === 0) return null;
        throw new Error(`geo blob ${sha256}: bytes ${off}..${off + len} came back empty`);
      }
      if (part.length !== len) throw new Error(`geo blob ${sha256}: bytes ${off}..${off + len} came back as ${part.length}`);
      part.copy(out, off);
    }
    return out;
  });
}

/**
 * Stores the file under its sha256 unless it is there already, in parts of
 * GEO_BLOB_PART_BYTES inside one transaction: a reader of the same sha256
 * sees nothing until the last part is in, and a second writer of the same
 * bytes waits on the key, finds the row and does nothing. The writes of the
 * 23 MB geoip.dat took 9.7 s on the dev machine (24.09), so no time limit.
 */
export async function writeGeoBlob(sha256: string, data: Uint8Array): Promise<void> {
  const view = (from: number, to: number) => Buffer.from(data.buffer, data.byteOffset + from, to - from);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const first = await client.query(
      'INSERT INTO geo_blobs (sha256, data, size_bytes) VALUES ($1, $2, $3) ON CONFLICT (sha256) DO NOTHING',
      [sha256, view(0, Math.min(GEO_BLOB_PART_BYTES, data.byteLength)), data.byteLength],
    );
    if (first.rowCount === 1) {
      for (let off = GEO_BLOB_PART_BYTES; off < data.byteLength; off += GEO_BLOB_PART_BYTES) {
        const end = Math.min(off + GEO_BLOB_PART_BYTES, data.byteLength);
        await client.query('UPDATE geo_blobs SET data = data || $1 WHERE sha256 = $2', [view(off, end), sha256]);
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}
