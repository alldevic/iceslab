import { prisma } from '../../prisma.js';
import { config } from '../../config.js';
import { getLogger } from '../../lib/infra/logger.js';

/**
 * 22.4: once a day the old versions of geo sets go. A set refreshed daily and
 * never cleaned kept every version it ever had (about 6.5 GB a year for an
 * 18 MB geoip). Kept per set: the current version, every version a node is
 * pinned to, and the `keep` latest by fetch time. The blobs no remaining
 * version points at go too; a blob shared by versions of different sets stays
 * while any of them is kept.
 */

export interface GeoPruneResult {
  versions: number;
  blobs: number;
  bytes: number;
}

export async function pruneGeoVersions(keep: number = config.GEO_KEEP_VERSIONS): Promise<GeoPruneResult> {
  const out: GeoPruneResult = { versions: 0, blobs: 0, bytes: 0 };
  const sets = await prisma.geoSet.findMany({
    select: {
      id: true,
      name: true,
      currentVersionId: true,
      versions: { select: { id: true, sha256: true }, orderBy: [{ fetchedAt: 'desc' }, { createdAt: 'desc' }] },
      pins: { select: { versionId: true } },
    },
  });
  for (const s of sets) {
    const keepIds = new Set<string>(s.pins.map((p) => p.versionId));
    if (s.currentVersionId) keepIds.add(s.currentVersionId);
    for (const v of s.versions.slice(0, keep)) keepIds.add(v.id);
    const drop = s.versions.filter((v) => !keepIds.has(v.id));
    if (drop.length === 0) continue;
    try {
      const done = await prisma.$transaction(async (tx) => {
        const deleted = await tx.geoSetVersion.deleteMany({ where: { id: { in: drop.map((v) => v.id) } } });
        const shas = [...new Set(drop.map((v) => v.sha256))];
        const orphans = await tx.geoBlob.findMany({ where: { sha256: { in: shas }, versions: { none: {} } }, select: { sha256: true, sizeBytes: true } });
        await tx.geoBlob.deleteMany({ where: { sha256: { in: orphans.map((b) => b.sha256) } } });
        return { versions: deleted.count, blobs: orphans.length, bytes: orphans.reduce((n, b) => n + b.sizeBytes, 0) };
      });
      out.versions += done.versions;
      out.blobs += done.blobs;
      out.bytes += done.bytes;
    } catch (err) {
      // A node got pinned to a dropped version meanwhile (the pin's foreign key
      // refuses): that set is cleaned tomorrow.
      getLogger().warn(`[geo] clean-up of "${s.name}" skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}
