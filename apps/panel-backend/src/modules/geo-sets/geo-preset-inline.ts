import type { RoutingPresetId } from '@iceslab/shared';
import { config } from '../../config.js';
import { splitGeoTags } from '../routing-presets/routing-presets.builtins.js';
import { getCategorySource } from './geo-category-source.js';
import { formatIp, geoipEntries, geositeEntries } from './geo-dat.js';
import type { GeoSiteDomain } from './geo-formats.js';
import { parsedVersion } from './geo-push.js';
import { servedSet } from './geo-self-host.js';

/**
 * The matchers of a built-in split preset, written out (milestone 12.5), for
 * the xray-json documents of clients that trim their geo files to the tags of
 * their own routing profile (Happ and INCY on mobile): a category the document
 * names is then not there. Taken from the current verified versions of the
 * sets the category source names (the built-in geosite and geoip by default,
 * milestone 22.2), in xray's own spelling.
 *
 * Both split presets (ru-split and cn-split), as the old fork's build did: the
 * categories are the ones its geo build copied through (`category-ru`,
 * `category-gov-ru`, `cn`; geoip `ru`, `cn`, `private`). `category-ads-all` is
 * named by the preset but not embedded here, and the document drops that rule
 * (4.2 MB of list; the old fork did the same), so it names no category either.
 * cn-split costs several MB a document (milestone 21.3, customer decision 2).
 *
 * null (the document names the categories, as the base writes it) while
 * SUBSCRIPTION_XRAY_GEO_INLINE is off, for proxy-all, and
 * whenever the answer would be partial: a set that is not served (no verified
 * version, or broken), a category the set does not have, or one that is empty.
 * A narrower split is worse than a document that names the categories.
 *
 * Domains only as xray reads the same category: plain -> `keyword:`, regex ->
 * `regexp:`, domain -> `domain:` (the name and its subdomains), full -> `full:`.
 * Networks IPv4 only: every path of the panel is IPv4 today, and an IPv6 network
 * would not match what an exit carries (TODO(m18.7): with IPv6 exits the region's
 * IP rule does not match IPv6 addresses until the lists carry them).
 */
export interface PresetGeoInline {
  /** Per geosite tag the preset names (lower case): matchers, de-duplicated, in file order. */
  domains: Record<string, string[]>;
  /** Per geoip tag the preset names (lower case): IPv4 networks as `a.b.c.d/n`, de-duplicated, in file order. */
  cidrs: Record<string, string[]>;
}

const XRAY_PREFIX: Record<GeoSiteDomain['type'], string> = { plain: 'keyword:', regex: 'regexp:', domain: 'domain:', full: 'full:' };

// By preset and the sha256 of both versions: a new current version is a new
// key, and the content under a sha never changes, so nothing goes stale.
const KEEP = 8;
const memo = new Map<string, PresetGeoInline | null>();

export async function presetGeoInline(preset: RoutingPresetId): Promise<PresetGeoInline | null> {
  if (!config.SUBSCRIPTION_XRAY_GEO_INLINE) return null;
  const want = splitGeoTags(preset);
  if (want.geosite.length === 0 || want.geoip.length === 0) return null;
  // 22.2: the sets the operator picked as the source of categories (the built-in ones by default).
  const source = await getCategorySource();
  const [site, ip] = await Promise.all([servedSet(source.geosite), servedSet(source.geoip)]);
  if (!site || !ip) return null;
  if (!want.geosite.every((t) => site.tags.has(t)) || !want.geoip.every((t) => ip.tags.has(t))) return null;

  const key = `${preset}|${site.name}|${site.sha256}|${ip.name}|${ip.sha256}`;
  if (memo.has(key)) return memo.get(key)!;
  const [s, i] = await Promise.all([parsedVersion(site.sha256, 'geosite'), parsedVersion(ip.sha256, 'geoip')]);
  const out: PresetGeoInline = { domains: {}, cidrs: {} };
  for (const t of want.geosite) out.domains[t] = categoryDomains(s, t);
  for (const t of want.geoip) {
    out.cidrs[t] = [
      ...new Set(
        geoipEntries(i.buf, i.index, t)
          .filter((c) => c.ip.length === 4)
          .map((c) => `${formatIp(c.ip)}/${c.prefix}`),
      ),
    ];
  }
  const complete = [...Object.values(out.domains), ...Object.values(out.cidrs)].every((l) => l.length > 0);
  const result = complete ? out : null;
  if (memo.size >= KEEP) memo.delete(memo.keys().next().value!);
  memo.set(key, result);
  return result;
}

/** A category in xray's spelling, de-duplicated, in file order. */
function categoryDomains(site: Awaited<ReturnType<typeof parsedVersion>>, tag: string): string[] {
  return [...new Set(geositeEntries(site.buf, site.index, tag).map((d) => XRAY_PREFIX[d.type] + d.value))];
}

export interface GeoCategories {
  /** Changes when the data does: the set, its version and the tags read. */
  key: string;
  /** Per tag found (lower case). A tag the set does not have is absent. */
  domains: Record<string, string[]>;
}

// By version and tag: the content under a sha never changes.
const KEEP_CATEGORIES = 32;
const categoryMemo = new Map<string, string[]>();

/**
 * Domain categories from the panel's category source, for whoever writes them
 * out whatever SUBSCRIPTION_XRAY_GEO_INLINE says (the v2rayTun routing header).
 * null when no geosite set is served.
 */
export async function geositeCategories(tags: readonly string[]): Promise<GeoCategories | null> {
  const site = await servedSet((await getCategorySource()).geosite);
  if (!site) return null;
  const have = [...new Set(tags)].filter((t) => site.tags.has(t)).sort();
  const domains: Record<string, string[]> = {};
  for (const t of have) {
    const key = `${site.sha256}|${t}`;
    let list = categoryMemo.get(key);
    if (!list) {
      list = categoryDomains(await parsedVersion(site.sha256, 'geosite'), t);
      if (categoryMemo.size >= KEEP_CATEGORIES) categoryMemo.delete(categoryMemo.keys().next().value!);
      categoryMemo.set(key, list);
    }
    domains[t] = list;
  }
  return { key: `${site.name}|${site.sha256}|${have.join(',')}`, domains };
}

/** For tests. */
export function resetPresetGeoInlineMemo(): void {
  memo.clear();
  categoryMemo.clear();
}
