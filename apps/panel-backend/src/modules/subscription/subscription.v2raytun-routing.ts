import { createHash } from 'node:crypto';
import type { GeoCategories } from '../geo-sets/geo-preset-inline.js';
import type { CustomDomainLists } from '../geo-sets/geo-ext-lists.js';
import {
  ADS_GEOSITE,
  BUILTIN_PRESET_RULES,
  type DeviceRouteAction,
  type DeviceRouteRule,
} from '../routing-presets/routing-presets.builtins.js';
import type { ResolvedPreset } from '../routing-presets/routing-presets.resolve.js';
import { kindOf, xrayDomain } from './subscription.device-rules.js';

/**
 * Split routing for the v2rayTun app: it takes xray routing rules for a
 * subscription from a `routing` response header, base64 of one JSON object
 * (docs.v2raytun.com/overview/supported-headers, github.com/v2RayTun/
 * sub-import-routing). Pure: the caller reads the settings and the geo data.
 *
 * The rules: the operator's block, direct and proxy lists, then the preset's,
 * then everything else into the tunnel. Domains and addresses are separate
 * rules (xray ANDs the fields of one rule). No `geosite:` is named: which geo
 * file the app has is not ours to know, so categories are written out.
 */

export type DirectTag = 'freedom' | 'direct';

/** Base64 characters. Every proxy on the way has to carry the header. */
export const ROUTING_HEADER_MAX = 16384;
const JSON_MAX_BYTES = (ROUTING_HEADER_MAX / 4) * 3;

/**
 * The region's zones when the panel has no geo data: without them nothing of
 * the region would go direct by name.
 */
const FALLBACK_ZONES: Record<string, readonly string[]> = {
  'ru-split': [
    'ru', 'su', 'xn--p1ai', 'moscow', 'tatar', 'xn--80adxhks', 'xn--d1acj3b', 'xn--80asehdb',
    'xn--80aswg', 'xn--p1acf', 'xn--c1avg', 'xn--j1aef',
  ].map((z) => `domain:${z}`),
  'cn-split': ['cn', 'xn--fiqs8s', 'xn--fiqz9s'].map((z) => `domain:${z}`),
};

export interface V2raytunRoutingInput {
  name: string;
  directTag: DirectTag;
  /** The operator's lists, `ext:` already expanded. */
  lists: CustomDomainLists | null;
  preset: ResolvedPreset;
  /** The panel's domain categories for `geositeTagsOf`; null when it serves none. */
  categories: GeoCategories | null;
}

type Built = {
  /** Entries left out: a geo name or an `ext:` link that could not be written out. */
  skipped: string[];
} & (
  | {
      header: string;
      /** Domains of the preset's categories that went in, of all it names. */
      domains: { taken: number; total: number };
    }
  | { header: null; bytes: number; limit: number }
);

/** `fresh`: built from content not built from before (the caller logs then). */
export type V2raytunRouting = Built & { fresh: boolean };

const presetRulesOf = (preset: ResolvedPreset): readonly DeviceRouteRule[] =>
  preset.kind === 'custom' ? preset.rules : BUILTIN_PRESET_RULES[preset.id];

const geositeTag = (m: string): string => m.slice('geosite:'.length).toLowerCase();

/** The categories the input names, ads left out: what to ask the geo data for. */
export function geositeTagsOf(lists: CustomDomainLists | null, preset: ResolvedPreset): string[] {
  const all = [
    ...(lists ? [...lists.block, ...lists.direct, ...lists.proxy] : []),
    ...presetRulesOf(preset).flatMap((r) => r.match),
  ];
  return [...new Set(all.filter((m) => m.startsWith('geosite:') && m !== ADS_GEOSITE).map(geositeTag))];
}

/** An id that is the same on every build and after a restart, shaped as a UUID. */
function stableId(seed: string): string {
  const h = createHash('sha256').update(`v2raytun-routing:${seed}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** One source rule before it is written out as up to three xray rules. */
interface Part {
  seed: string;
  label: string;
  tag: string;
  domains: string[];
  /** Category domains that go in while there is room. */
  optional: string[];
  ip: string[];
  ports: string[];
}

const emptyPart = (seed: string, label: string, tag: string): Part => ({
  seed,
  label,
  tag,
  domains: [],
  optional: [],
  ip: [],
  ports: [],
});

function domainRule(p: Part, domain: string[]): Record<string, unknown> {
  return {
    type: 'field',
    outboundTag: p.tag,
    __id__: stableId(`${p.seed}:domain`),
    domain,
    domainMatcher: 'hybrid',
    __name__: `${p.label} domains`,
  };
}

function rulesOf(p: Part): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (p.domains.length) out.push(domainRule(p, p.domains));
  const rest = (kind: string, field: Record<string, unknown>, what: string) =>
    out.push({
      type: 'field',
      outboundTag: p.tag,
      __id__: stableId(`${p.seed}:${kind}`),
      ...field,
      __name__: `${p.label} ${what}`,
    });
  if (p.ip.length) rest('ip', { ip: p.ip }, 'addresses');
  if (p.ports.length) rest('port', { port: p.ports.join(',') }, 'ports');
  return out;
}

/** A zone: a whole top-level domain (`domain:ru`, `domain:xn--p1ai`). */
const isZone = (d: string): boolean => d.startsWith('domain:') && !d.includes('.');

/**
 * What is already written, by the first rule that holds it: an entry that an
 * earlier or the same rule catches anyway is not worth its bytes.
 */
class Taken {
  private readonly exact = new Map<string, number>();
  private readonly suffix = new Map<string, number>();

  add(entry: string, rule: number): void {
    if (!this.exact.has(entry)) this.exact.set(entry, rule);
    if (entry.startsWith('domain:') && !this.suffix.has(entry.slice(7))) this.suffix.set(entry.slice(7), rule);
  }

  covers(entry: string, rule: number): boolean {
    if ((this.exact.get(entry) ?? Infinity) <= rule) return true;
    let name = entry.startsWith('domain:') ? entry.slice(7) : entry.startsWith('full:') ? entry.slice(5) : null;
    while (name !== null) {
      if ((this.suffix.get(name) ?? Infinity) <= rule) return true;
      const dot = name.indexOf('.');
      name = dot < 0 ? null : name.slice(dot + 1);
    }
    return false;
  }
}

function build(input: V2raytunRoutingInput): Built {
  const { directTag, lists, preset, categories } = input;
  const skipped: string[] = [];
  const tagOf: Record<DeviceRouteAction, string> = { block: 'block', direct: directTag, proxy: 'proxy' };

  /** A category's domains, or null (and the entry noted) when there is no data for it. */
  const category = (m: string): string[] | null => {
    const got = categories?.domains[geositeTag(m)];
    if (!got) skipped.push(m);
    return got ?? null;
  };
  /** A literal domain, or null for a link only the panel can resolve. */
  const literal = (m: string): string | null => {
    if (/^ext(-[a-z]+)?:/.test(m)) {
      skipped.push(m);
      return null;
    }
    return xrayDomain(m);
  };

  const parts: Part[] = [];
  // The operator's own lists: all of it has to go in, categories included.
  for (const [bucket, label] of [
    ['block', 'Block list'],
    ['direct', 'Direct list'],
    ['proxy', 'Proxy list'],
  ] as const) {
    const part = emptyPart(`list:${bucket}`, label, tagOf[bucket]);
    for (const m of lists?.[bucket] ?? []) {
      if (m === ADS_GEOSITE) continue;
      if (m.startsWith('geosite:')) {
        for (const d of category(m) ?? []) part.domains.push(d);
      } else {
        const d = literal(m);
        if (d) part.domains.push(d);
      }
    }
    parts.push(part);
  }
  const listParts = parts.length;

  // The preset: literals as they are; of a category, the zones now and the rest
  // after the budget is known.
  const zones: string[][] = [];
  presetRulesOf(preset).forEach((r, i) => {
    const action = r.action === 'direct' ? 'Direct' : r.action === 'block' ? 'Block' : 'Proxy';
    const part = emptyPart(`preset:${preset.id}:${i}`, r.note || action, tagOf[r.action]);
    const expanded: string[] = [];
    let named = false;
    let found = false;
    for (const m of r.match) {
      if (m === ADS_GEOSITE) continue;
      if (m.startsWith('geosite:')) {
        named = true;
        const list = category(m);
        if (list) {
          found = true;
          for (const d of list) expanded.push(d);
        }
      } else if (kindOf(m) === 'port') part.ports.push(m.slice('port:'.length));
      else if (kindOf(m) === 'ip') part.ip.push(m);
      else {
        const d = literal(m);
        if (d) part.domains.push(d);
      }
    }
    if (named && !found && preset.kind === 'builtin') expanded.push(...(FALLBACK_ZONES[preset.id] ?? []));
    zones[parts.length] = expanded.filter(isZone);
    part.optional = expanded.filter((d) => !isZone(d));
    parts.push(part);
  });

  const taken = new Taken();
  parts.forEach((p, i) => p.domains.forEach((d) => taken.add(d, i)));
  let total = 0;
  let fitted = 0;
  parts.forEach((p, i) => {
    total += p.optional.length + (zones[i]?.length ?? 0);
    const own: string[] = [];
    for (const z of zones[i] ?? []) {
      if (taken.covers(z, i)) continue;
      taken.add(z, i);
      own.push(z);
    }
    fitted += own.length;
    // Zones lead the rule's list.
    if (i >= listParts) p.domains = [...own, ...p.domains];
  });

  const catchAll = {
    type: 'field',
    outboundTag: 'proxy',
    __id__: stableId('rest'),
    network: 'tcp,udp',
    __name__: 'Everything else',
  };
  const object = () => ({
    // An address rule never fires under AsIs for a connection by name, and the
    // catch-all always matches before IPIfNonMatch's second pass (see
    // fillXrayFrame in formats/xrayjson.ts).
    domainStrategy: parts.some((p) => p.ip.length > 0) ? 'IPOnDemand' : 'AsIs',
    id: stableId('object'),
    balancers: [],
    domainMatcher: 'hybrid',
    name: input.name,
    rules: [...parts.flatMap(rulesOf), catchAll],
  });
  const bytesOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

  let size = bytesOf(object());
  if (size > JSON_MAX_BYTES) return { skipped, header: null, bytes: size, limit: JSON_MAX_BYTES };

  // The rest of the categories, in file order, while there is room. The size is
  // added up entry by entry: serialising the object for each would not do.
  fill: for (const [i, p] of parts.entries()) {
    for (const d of p.optional) {
      if (taken.covers(d, i)) continue;
      // The entry and its comma; the first one of a rule brings the rule.
      const cost = 1 + (p.domains.length > 0 ? bytesOf(d) : bytesOf(domainRule(p, [d])));
      if (size + cost > JSON_MAX_BYTES) break fill;
      size += cost;
      p.domains.push(d);
      taken.add(d, i);
      fitted += 1;
    }
  }

  return {
    skipped,
    header: Buffer.from(JSON.stringify(object()), 'utf8').toString('base64'),
    domains: { taken: fitted, total },
  };
}

// By content: every fetch of a subscription asks, and the answer changes only
// with the lists, the preset, the tag, the name or the geo data.
const KEEP = 32;
const memo = new Map<string, Built>();

export function buildV2raytunRouting(input: V2raytunRoutingInput): V2raytunRouting {
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        input.name,
        input.directTag,
        input.lists,
        input.preset.id,
        presetRulesOf(input.preset),
        input.categories?.key ?? null,
      ]),
    )
    .digest('base64');
  const hit = memo.get(key);
  if (hit) return { ...hit, fresh: false };
  const built = build(input);
  if (memo.size >= KEEP) memo.delete(memo.keys().next().value!);
  memo.set(key, built);
  return { ...built, fresh: true };
}

/** For tests. */
export function resetV2raytunRoutingMemo(): void {
  memo.clear();
}
