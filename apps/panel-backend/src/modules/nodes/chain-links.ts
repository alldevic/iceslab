import {
  LINK_DOWN_DIALS_DEFAULT,
  LINK_DOWN_DIALS_MAX,
  LINK_DOWN_PROBES_DEFAULT,
  LINK_DOWN_PROBES_MAX,
  LINK_RECOVER_POLLS,
  type ChainLinkStat,
  type ChainLinkState,
  type ChainStatus,
  type StoredChainStatus,
} from '@iceslab/shared';
import { prisma } from '../../prisma.js';

/**
 * 23.4: what the panel makes of the rows `chain.links[]` carries.
 *
 * The agent reports counters that move on every poll (failed dials of the last
 * two minutes, the last probe delay). Written as they come they would rewrite
 * the node row every 30 seconds, so the poller keeps only what they MEAN: per
 * link an up/down state, kept in `nodes.chain_status.linkStates`, written when
 * it changes (`chainWorthWriting`, the same rule as `coresWorthWriting`).
 *
 * Which tags are links: a member of a urltest group (the row has `group`), and
 * a single leg `out-d<tag>` that failed dials (a cascade without a backup has
 * no members). A group's own row (`now`) is skipped: a dial through the group
 * is credited by the agent to the member it had selected, so the group would
 * only repeat it. Any other tag (`direct`, a socks hand-off) failing dials is a
 * destination's trouble, not a link's.
 *
 * Down: `failedDials2m >= linkDownDials` OR, when the agent reported it,
 * `consecutiveFails >= linkDownProbes`. Absent `consecutiveFails` is unknown,
 * never a pass or a fail: sing-box erases a member's history on a failed probe
 * and probes only while traffic touches the group, so on an idle cascade the
 * dials are the signal.
 *
 * 23.8: a member of a selector group (a backup link) carries the agent's own
 * verdict `health`. `down` is down at once: the agent has already moved the
 * group, and waiting for the thresholds would show a working failover as a
 * healthy link for minutes (198 s on the stand). Where `health` is present it
 * is the only reading; the thresholds stay for what has none (a cascade
 * without a backup). A selector group's row (`failover`, `switchedAt`) says the
 * backup carries the traffic: it is copied onto the members of that group.
 *
 * `health: 'up'` is taken at once as well (the stand saw the panel mark a
 * recovery ~40 s after the agent: the second poll was a hysteresis the agent's
 * verdict does not need).
 *
 * Up again, where the agent gives no `health`: under both thresholds for LINK_RECOVER_POLLS polls in a row (a minute
 * at the 30 s poll). The two-minute dial window already stretches a recovery by
 * itself; the second poll keeps one quiet sample from ending an outage that is
 * still flapping. A tag the agent no longer lists is counted as under the
 * thresholds: a plain leg is listed only while it fails dials, so its silence
 * is the recovery.
 */

export interface LinkThresholds {
  dials: number;
  probes: number;
}

export const DEFAULT_LINK_THRESHOLDS: LinkThresholds = {
  dials: LINK_DOWN_DIALS_DEFAULT,
  probes: LINK_DOWN_PROBES_DEFAULT,
};

export interface LinkChange {
  tag: string;
  group?: string;
  to: 'up' | 'down';
  failedDials2m: number;
  consecutiveFails?: number;
}

export interface LinkDerivation {
  states: ChainLinkState[];
  changes: LinkChange[];
}

const PLAIN_LEG = /^out-d\d+(-\d+)?$/;

/** Rows that are links, by tag. */
function linkRows(links: ChainLinkStat[] | undefined): Map<string, ChainLinkStat> {
  const out = new Map<string, ChainLinkStat>();
  for (const r of links ?? []) {
    // A group is skipped, unless it is itself a member of another (23.8: the
    // urltest of a pool's rank under the selector): that is a link too.
    if (r.now !== undefined && r.group === undefined) continue;
    if (r.group === undefined && !PLAIN_LEG.test(r.tag)) continue;
    out.set(r.tag, r);
  }
  return out;
}

function overThreshold(r: ChainLinkStat | undefined, th: LinkThresholds): boolean {
  if (!r) return false;
  // 24.2: `unknown` is no data (the agent has no good probe yet), not a verdict: the counters decide.
  if (r.health === 'up' || r.health === 'down') return r.health === 'down';
  return r.failedDials2m >= th.dials || (r.consecutiveFails !== undefined && r.consecutiveFails >= th.probes);
}

/** One poll's worth of derivation. `chain` is the agent's block of a poll that answered. */
export function deriveLinkStates(
  stored: readonly ChainLinkState[] | null | undefined,
  chain: Pick<ChainStatus, 'running' | 'links'>,
  th: LinkThresholds,
  nowIso: string,
): LinkDerivation {
  const prev = new Map((stored ?? []).map((s) => [s.tag, s]));
  // A chain that is not running says nothing about its links.
  if (!chain.running) return { states: [...prev.values()], changes: [] };

  const rows = linkRows(chain.links);
  // 23.8: the selector groups that stand off their first member.
  const away = new Map<string, { switchedAt?: string }>();
  for (const g of chain.links ?? []) {
    if (g.now !== undefined && g.group === undefined && g.failover === true) away.set(g.tag, g.switchedAt !== undefined ? { switchedAt: g.switchedAt } : {});
  }
  const states: ChainLinkState[] = [];
  const changes: LinkChange[] = [];

  for (const [tag, r] of rows) {
    const before = prev.get(tag);
    const bad = overThreshold(r, th);
    const snapshot = {
      ...(r.selected !== undefined ? { selected: r.selected } : {}),
      ...(r.lastDelayMs !== undefined ? { lastDelayMs: r.lastDelayMs } : {}),
      ...(r.consecutiveFails !== undefined ? { consecutiveFails: r.consecutiveFails } : {}),
      failedDials2m: r.failedDials2m,
      ...(r.group !== undefined && away.has(r.group) ? { failover: true, ...away.get(r.group) } : {}),
    };
    const head = { tag, ...(r.group !== undefined ? { group: r.group } : {}) };
    if (bad) {
      const wasDown = before?.state === 'down';
      states.push({ ...head, state: 'down', since: wasDown ? before.since : nowIso, ...snapshot });
      if (!wasDown) changes.push({ tag, ...(r.group ? { group: r.group } : {}), to: 'down', failedDials2m: r.failedDials2m, ...(r.consecutiveFails !== undefined ? { consecutiveFails: r.consecutiveFails } : {}) });
    } else if (before?.state === 'down') {
      const n = (before.recovering ?? 0) + 1;
      // 23.8: the agent's `up` is a verdict, not a quiet sample: it has already
      // held the member through its own return window, so it is taken at once.
      if (r.health === 'up' || n >= LINK_RECOVER_POLLS) {
        states.push({ ...head, state: 'up', since: nowIso, ...snapshot });
        changes.push({ tag, ...(r.group ? { group: r.group } : {}), to: 'up', failedDials2m: r.failedDials2m, ...(r.consecutiveFails !== undefined ? { consecutiveFails: r.consecutiveFails } : {}) });
      } else {
        states.push({ ...head, state: 'down', since: before.since, recovering: n, ...snapshot });
      }
    } else {
      states.push({ ...head, state: 'up', since: before?.since ?? nowIso, ...snapshot });
    }
  }
  // A single leg is listed only while it fails dials, and a leg that is up is
  // not news: it is kept while it is down or recovering, never as an `up` row
  // (that row would come and go with every stray failed dial, a write each).
  for (let i = states.length - 1; i >= 0; i--) {
    if (states[i]!.group === undefined && states[i]!.state === 'up') states.splice(i, 1);
  }

  // Stored links the agent no longer lists: under the thresholds by definition.
  for (const before of prev.values()) {
    if (rows.has(before.tag)) continue;
    if (before.state !== 'down') continue; // an up link that vanished is just gone (a cascade edited)
    const n = (before.recovering ?? 0) + 1;
    if (n >= LINK_RECOVER_POLLS) {
      changes.push({ tag: before.tag, ...(before.group ? { group: before.group } : {}), to: 'up', failedDials2m: 0 });
    } else {
      states.push({ tag: before.tag, ...(before.group ? { group: before.group } : {}), state: 'down', since: before.since, recovering: n, failedDials2m: 0 });
    }
  }
  return { states, changes };
}

/** The ten minutes after which the snapshot counters are written again, as `RESTARTS_HEARTBEAT_MS`. */
const LINKS_HEARTBEAT_MS = 10 * 60 * 1000;

/** The block as stored for a poll: the raw rows replaced by the derived states. */
export function storedChainOf(
  chain: ChainStatus,
  states: ChainLinkState[],
  prior: StoredChainStatus | null,
  nowIso: string,
): StoredChainStatus {
  const { links: _links, ...rest } = chain;
  void _links;
  return {
    ...rest,
    ...(states.length > 0
      ? { linkStates: states, linksObservedAt: sameCore(prior?.linkStates, states) ? (prior?.linksObservedAt ?? nowIso) : nowIso }
      : {}),
  };
}

/** What identifies a state without its snapshot counters. */
function core(s: ChainLinkState): unknown[] {
  return [s.tag, s.group ?? null, s.state, s.since, s.recovering ?? 0, s.selected ?? null, s.failover ?? null, s.switchedAt ?? null];
}

function sameCore(a: readonly ChainLinkState[] | undefined, b: readonly ChainLinkState[] | undefined): boolean {
  return JSON.stringify((a ?? []).map(core)) === JSON.stringify((b ?? []).map(core));
}

/**
 * Should `fresh` replace `stored`? Everything but the counter snapshot decides
 * at once; the snapshot alone only on the heartbeat, so a busy link's failed
 * dials do not rewrite the row on every tick.
 */
export function chainWorthWriting(
  stored: StoredChainStatus | null,
  fresh: StoredChainStatus | null,
  nowMs: number,
): boolean {
  if (stored === null || fresh === null) return stored !== fresh;
  const strip = (c: StoredChainStatus) => {
    const { linkStates, linksObservedAt, ...rest } = c;
    void linksObservedAt;
    return { rest, core: (linkStates ?? []).map(core) };
  };
  if (JSON.stringify(strip(stored)) !== JSON.stringify(strip(fresh))) return true;
  if (!fresh.linkStates || fresh.linkStates.length === 0) return false;
  const at = Date.parse(stored.linksObservedAt ?? '');
  return !Number.isFinite(at) || nowMs - at >= LINKS_HEARTBEAT_MS;
}

/** `linkAlerts`, `linkDownDials` and `linkDownProbes` as the operator set them; unset or unreadable = the defaults. */
export function linkSettingsOf(rows: { key: string; value: unknown }[]): { alerts: boolean; thresholds: LinkThresholds } {
  const by = new Map(rows.map((r) => [r.key, r.value]));
  const int = (v: unknown, max: number): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max ? v : undefined;
  return {
    alerts: by.get('linkAlerts') !== false,
    thresholds: {
      dials: int(by.get('linkDownDials'), LINK_DOWN_DIALS_MAX) ?? LINK_DOWN_DIALS_DEFAULT,
      probes: int(by.get('linkDownProbes'), LINK_DOWN_PROBES_MAX) ?? LINK_DOWN_PROBES_DEFAULT,
    },
  };
}

export async function linkSettings(): Promise<ReturnType<typeof linkSettingsOf>> {
  return linkSettingsOf(
    await prisma.appSetting.findMany({
      where: { key: { in: ['linkAlerts', 'linkDownDials', 'linkDownProbes'] } },
      select: { key: true, value: true },
    }),
  );
}

/** The cascades a chain tag of this node belongs to (`out-d<tag>…`: the direction tag of a link out of this node). */
export async function cascadesOfLink(nodeId: string, tag: string): Promise<{ id: string; name: string }[]> {
  const m = /^out-d(\d+)/.exec(tag);
  if (!m) return [];
  const rows = await prisma.cascadeLink.findMany({
    where: { fromNodeId: nodeId, directionTag: Number(m[1]) },
    select: { cascade: { select: { id: true, name: true } } },
  });
  const seen = new Map(rows.map((r) => [r.cascade.id, r.cascade.name]));
  return [...seen].map(([id, name]) => ({ id, name }));
}
