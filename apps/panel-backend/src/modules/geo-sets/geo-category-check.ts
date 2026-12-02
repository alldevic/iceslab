import type { GeoSetKind } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import { BUILTIN_PRESET_RULES } from '../routing-presets/routing-presets.builtins.js';
import { DEFAULT_CATEGORY_SOURCE, type CategorySource } from './geo-category-source.js';
import { collectGeoUses } from './geo-refs.js';
import { setTagNames } from './geo-sets.service.js';

/** The checks on the `geoCategorySource` setting (milestone 22.2); the reading of it is geo-category-source.ts. */

export interface CategorySourceProblem {
  kind: GeoSetKind;
  set: string;
  /** `missing` (no such set), `kind`, `not-verified`, `tags`. */
  code: 'missing' | 'kind' | 'not-verified' | 'tags';
  message: string;
  /** For `tags`: the bare tags the set lacks, as the rules and presets spell them. */
  tags?: string[];
}

export class GeoCategorySourceError extends Error {
  readonly code = 'GEO_CATEGORY_SOURCE_INVALID';
  constructor(public readonly problems: CategorySourceProblem[]) {
    super(`the category source cannot be taken: ${problems.map((p) => p.message).join('; ')}`);
    this.name = 'GeoCategorySourceError';
  }
}

/** The bare tags per kind the panel needs the source to have: the built-in presets', and those the rules of nodes, route policies and node DNS name. */
export async function requiredCategoryTags(): Promise<Record<GeoSetKind, string[]>> {
  const need: Record<GeoSetKind, Set<string>> = { geosite: new Set(), geoip: new Set() };
  for (const rules of Object.values(BUILTIN_PRESET_RULES)) {
    for (const r of rules) {
      for (const m of r.match) {
        if (m.startsWith('geosite:')) need.geosite.add(m.slice(8).toLowerCase());
        else if (m.startsWith('geoip:')) need.geoip.add(m.slice(6).toLowerCase());
      }
    }
  }
  for (const s of await collectGeoUses(DEFAULT_CATEGORY_SOURCE)) {
    if (s.ref.entry.startsWith('geosite:')) need.geosite.add(s.ref.baseTag);
    else if (s.ref.entry.startsWith('geoip:')) need.geoip.add(s.ref.baseTag);
  }
  return { geosite: [...need.geosite].sort(), geoip: [...need.geoip].sort() };
}

/**
 * Checks a new source before it is saved: each set exists, is of the kind, has
 * a verified version, and holds every tag the presets and the rules name bare.
 * Going back to the built-in sets is never refused (the way out of a bad pick).
 */
export async function assertCategorySource(next: CategorySource): Promise<void> {
  const problems: CategorySourceProblem[] = [];
  let required: Record<GeoSetKind, string[]> | null = null;
  for (const kind of ['geosite', 'geoip'] as const) {
    const name = next[kind];
    if (name === DEFAULT_CATEGORY_SOURCE[kind]) continue;
    const set = await prisma.geoSet.findUnique({ where: { name }, select: { kind: true, status: true, currentVersionId: true } });
    if (!set) {
      problems.push({ kind, set: name, code: 'missing', message: `there is no geo set "${name}"` });
      continue;
    }
    if (set.kind !== kind) {
      problems.push({ kind, set: name, code: 'kind', message: `"${name}" is a ${set.kind} set, ${kind} is asked for` });
      continue;
    }
    if (!set.currentVersionId || set.status !== 'verified') {
      problems.push({ kind, set: name, code: 'not-verified', message: `"${name}" has no verified version (${set.status})` });
      continue;
    }
    required ??= await requiredCategoryTags();
    const have = (await setTagNames(name)) ?? new Set<string>();
    const lacks = required[kind].filter((t) => !have.has(t));
    if (lacks.length > 0) {
      problems.push({
        kind,
        set: name,
        code: 'tags',
        tags: lacks,
        message: `"${name}" lacks ${lacks.map((t) => `${kind}:${t}`).join(', ')}`,
      });
    }
  }
  if (problems.length > 0) throw new GeoCategorySourceError(problems);
}

/** The nodes whose rules name a bare `geosite:` / `geoip:` of a kind that changes: they need a new push. */
export async function nodesTouchedBySource(prev: CategorySource, next: CategorySource): Promise<string[]> {
  const kinds = (['geosite', 'geoip'] as const).filter((k) => prev[k] !== next[k]);
  if (kinds.length === 0) return [];
  const ids = new Set<string>();
  for (const s of await collectGeoUses(DEFAULT_CATEGORY_SOURCE)) {
    if (!kinds.some((k) => s.ref.entry.startsWith(`${k}:`))) continue;
    for (const id of s.nodeIds) ids.add(id);
  }
  return [...ids];
}
