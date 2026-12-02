import { config } from '../../config.js';
import { readGeoBlob } from './geo-blob.js';
import { parseGeoDat, type GeoDatIndex } from './geo-dat.js';
import type { GeoSetKind } from '@iceslab/shared';

/**
 * The one cache of geo files by sha256, for the push to a node, the public
 * delivery, the `.srs` compiler, the ext-lists and the xray-json inlining
 * (22.1; before it each kept its own copy, the push four parsed files with the
 * bytes read through Prisma's hex strings). The content under a sha256 never
 * changes, so an entry is never stale; it only has to be bounded. The files
 * are tens of megabytes in a Postgres `bytea`, and the public address has one
 * token for everybody: reading them from the table on every request is not an
 * option. The backend image writes nothing to disk (geo.prisma), so this is in
 * the process: least recently used goes first, the total stays under the cap
 * (GEO_CACHE_MAX_MB). A file larger than the cap is served and not kept.
 *
 * An entry is the bytes and, per kind, the index of their tags (made on the
 * first ask, kept with the bytes). Concurrent misses for one sha256 share one
 * read.
 */
export function geoCacheMaxBytes(): number {
  return config.GEO_CACHE_MAX_MB * 1024 * 1024;
}

/** The file's bytes and what was read from them. */
export interface GeoFile {
  buf: Buffer;
  /** The tag index as `kind`, parsed once per entry. Throws GeoDatError. */
  index(kind: GeoSetKind): GeoDatIndex;
}

/** The bytes as a cache entry (not kept): for tests and one-off readers. */
export function geoFileOf(buf: Buffer): GeoFile {
  const indexes = new Map<GeoSetKind, GeoDatIndex>();
  return {
    buf,
    index(kind) {
      let ix = indexes.get(kind);
      if (!ix) {
        ix = parseGeoDat(buf, kind);
        indexes.set(kind, ix);
      }
      return ix;
    },
  };
}

const entries = new Map<string, GeoFile>();
const loading = new Map<string, Promise<GeoFile | null>>();
let total = 0;

function keep(sha256: string, file: GeoFile): void {
  const cap = geoCacheMaxBytes();
  if (file.buf.length > cap) return;
  total += file.buf.length;
  entries.set(sha256, file);
  for (const [k, v] of entries) {
    if (total <= cap) break;
    if (k === sha256) continue;
    entries.delete(k);
    total -= v.buf.length;
  }
}

/** The file by sha256, or null when no blob has it. */
export async function geoFileBySha(sha256: string): Promise<GeoFile | null> {
  const hit = entries.get(sha256);
  if (hit) {
    // Re-insert: Map order is the recency order.
    entries.delete(sha256);
    entries.set(sha256, hit);
    return hit;
  }
  const pending = loading.get(sha256);
  if (pending) return pending;
  const read = (async () => {
    const buf = await readGeoBlob(sha256);
    if (!buf) return null;
    const file = geoFileOf(buf);
    keep(sha256, file);
    return file;
  })().finally(() => loading.delete(sha256));
  loading.set(sha256, read);
  return read;
}

/** The file's bytes, or null when no blob has this sha256. */
export async function geoPublicBytes(sha256: string): Promise<Buffer | null> {
  return (await geoFileBySha(sha256))?.buf ?? null;
}

/** For tests. */
export function resetGeoPublicCache(): void {
  entries.clear();
  loading.clear();
  total = 0;
}

export function geoPublicCacheStats(): { files: number; bytes: number } {
  return { files: entries.size, bytes: total };
}

/** What the panel builds a rule-set of one tag up to, in JSON bytes: under the
 *  cache's budget, and at least 64 MB so a cache turned small does not turn
 *  the big tags off. */
export function geoRuleSetMaxBytes(): number {
  return Math.max(64 * 1024 * 1024, geoCacheMaxBytes());
}
