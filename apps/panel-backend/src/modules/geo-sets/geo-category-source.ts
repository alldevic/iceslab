import { GEO_BUILTIN_NAMES, GEO_SET_NAME, type GeoSetKind, type GeoSetUse } from '@iceslab/shared';
import { prisma } from '../../prisma.js';

/**
 * Where `geosite:<tag>` and `geoip:<tag>` come from (milestone 22.2). The
 * built-in sets (v2fly) unless the operator picked others, by the panel
 * setting `geoCategorySource` = `{ geosite: <set>, geoip: <set> }`. The choice
 * is the reading of every bare reference the panel renders: the built-in split
 * presets (inlined into xray-json, `.srs` and Clash files under GEO_SELF_HOST),
 * the rules of node policies, route policies and node DNS (as `ext:` of the
 * chosen set, laid out on the nodes and pinned like any other). The built-in
 * source is the identity: nothing is rewritten, nothing changes by a byte.
 */

export const GEO_CATEGORY_SOURCE_KEY = 'geoCategorySource';

export interface CategorySource {
  geosite: string;
  geoip: string;
}

export const DEFAULT_CATEGORY_SOURCE: Readonly<CategorySource> = {
  geosite: GEO_BUILTIN_NAMES.geosite,
  geoip: GEO_BUILTIN_NAMES.geoip,
};

export function isDefaultSource(s: CategorySource): boolean {
  return s.geosite === DEFAULT_CATEGORY_SOURCE.geosite && s.geoip === DEFAULT_CATEGORY_SOURCE.geoip;
}

/** The stored value as a source: a damaged row, or a half of it, reads as the default for that half. */
export function parseCategorySource(raw: unknown): CategorySource {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const pick = (k: GeoSetKind): string => {
    const v = o[k];
    return typeof v === 'string' && (v === DEFAULT_CATEGORY_SOURCE[k] || GEO_SET_NAME.test(v)) ? v : DEFAULT_CATEGORY_SOURCE[k];
  };
  return { geosite: pick('geosite'), geoip: pick('geoip') };
}

/** Read from the table on each call: a row of the settings, asked by the pushes and the subscription, not per packet. */
export async function getCategorySource(): Promise<CategorySource> {
  const row = await prisma.appSetting.findUnique({ where: { key: GEO_CATEGORY_SOURCE_KEY }, select: { value: true } });
  return parseCategorySource(row?.value);
}

/**
 * One rule entry as it is drawn for the nodes. A bare `geosite:X` / `geoip:X`
 * is `ext:<set>:X` of the chosen set (`ext-ip:` for an address in a list that
 * mixes names and addresses, `qualified`); anything else, and everything while
 * the source is the built-in one, passes through as it came.
 */
export function rewriteGeoEntry(entry: string, source: CategorySource, qualified = false): string {
  const e = entry.trim();
  if (e.startsWith('geosite:') && source.geosite !== DEFAULT_CATEGORY_SOURCE.geosite) {
    return `ext:${source.geosite}:${e.slice('geosite:'.length)}`;
  }
  if (e.startsWith('geoip:') && source.geoip !== DEFAULT_CATEGORY_SOURCE.geoip) {
    return `${qualified ? 'ext-ip' : 'ext'}:${source.geoip}:${e.slice('geoip:'.length)}`;
  }
  return entry;
}

export function rewriteGeoEntries(entries: readonly string[], source: CategorySource, qualified = false): string[] {
  return isDefaultSource(source) ? [...entries] : entries.map((e) => rewriteGeoEntry(e, source, qualified));
}

/** A node DNS block with its geo references drawn for the chosen source; the same object when nothing changes. */
export function rewriteDnsGeo<T extends { servers?: { domains?: string[]; expectIps?: string[] }[] }>(
  dns: T | null | undefined,
  source: CategorySource,
): T | null | undefined {
  if (!dns || isDefaultSource(source) || !Array.isArray(dns.servers)) return dns;
  return {
    ...dns,
    servers: dns.servers.map((s) => ({
      ...s,
      ...(s.domains ? { domains: rewriteGeoEntries(s.domains, source) } : {}),
      ...(s.expectIps ? { expectIps: rewriteGeoEntries(s.expectIps, source) } : {}),
    })),
  };
}

/** Who holds `setName` as the source of categories (the delete and rename guard): one use per kind it is chosen for. */
export async function categorySourceUses(setName: string): Promise<GeoSetUse[]> {
  const src = await getCategorySource();
  return (['geosite', 'geoip'] as const)
    .filter((k) => src[k] === setName && !(setName === DEFAULT_CATEGORY_SOURCE[k]))
    .map((k) => ({ kind: 'category-source' as const, id: k, name: `${GEO_CATEGORY_SOURCE_KEY}.${k}` }));
}
