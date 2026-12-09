import {
  AGENT_FEATURE_CHAIN_FAILOVER_2,
  LINK_DOWN_DIALS_DEFAULT,
  LINK_DOWN_DIALS_MAX,
  LINK_DOWN_PROBES_DEFAULT,
  LINK_DOWN_PROBES_MAX,
  LINK_RECOVER_HOLD_DEFAULT,
  LINK_RECOVER_HOLD_MAX,
  LINK_RECOVER_POLLS,
  linkRecoverDialsDefault,
  type ChainLinkStat,
  type ChainLinkState,
  type ChainStatus,
  type StoredChainStatus,
} from '@iceslab/shared';
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../prisma.js';
import { eventBus } from '../../lib/infra/event-bus.js';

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
 * Up again, where the agent gives no `health` (24.2: `unknown` is no health):
 * quiet for LINK_RECOVER_POLLS polls in a row AND for `holdSec` seconds (24.5).
 * Quiet is fewer failed dials than `recoverDials` (a quarter of the down
 * threshold, not the threshold itself: a count that wavers around N must not
 * make a storm of down/up) and no failed probe. A poll that is neither quiet
 * nor down keeps the link down and restarts the stretch. A tag the agent no
 * longer lists is counted as quiet: a plain leg is listed only while it fails
 * dials, so its silence is the recovery.
 *
 * 24.5: a group `out-d<tag>` without a backup is not a link. An agent before
 * 24.2 credits the dials of a group to the group itself (it has no clash_api to
 * learn the selected member): when the group has exactly one member in the
 * rendered chain, the panel moves them onto that member. A pool direction over
 * several legs stays one link row. Only `out-d0` over several directions is
 * dropped: its dials cannot be told apart.
 */

export interface LinkThresholds {
  dials: number;
  probes: number;
  /** 24.5: failed dials below which a down link may recover. */
  recoverDials: number;
  /** 24.5: seconds of quiet before a down link is up again. */
  holdSec: number;
}

export const DEFAULT_LINK_THRESHOLDS: LinkThresholds = {
  dials: LINK_DOWN_DIALS_DEFAULT,
  probes: LINK_DOWN_PROBES_DEFAULT,
  recoverDials: linkRecoverDialsDefault(LINK_DOWN_DIALS_DEFAULT),
  holdSec: LINK_RECOVER_HOLD_DEFAULT,
};

/** The urltest groups without a backup of a rendered chain config: group tag -> its members. */
export type ChainGroups = ReadonlyMap<string, readonly string[]>;

const GROUP_TAG = /^out-d\d+$/;

/** `ChainGroups` of a chain config (`getChainForNode().config`). Selector groups (a backup) are not in it. */
export function plainGroupsOf(config: unknown): ChainGroups {
  const out = new Map<string, string[]>();
  const list = (config as { outbounds?: unknown } | null | undefined)?.outbounds;
  if (!Array.isArray(list)) return out;
  for (const o of list as { type?: unknown; tag?: unknown; outbounds?: unknown }[]) {
    if (o?.type !== 'urltest' || typeof o.tag !== 'string' || !GROUP_TAG.test(o.tag) || !Array.isArray(o.outbounds)) continue;
    out.set(o.tag, o.outbounds.filter((m): m is string => typeof m === 'string'));
  }
  return out;
}

/**
 * A group that is not a link: the Auto line `out-d0` always, and a single-member
 * group where the config says so. A pool direction `out-d<N>` over several legs is
 * ONE link (sing-box names the group in the log, so its failures are its own).
 */
function isPlainGroup(tag: string, groups: ChainGroups | undefined): boolean {
  return tag === 'out-d0' || (GROUP_TAG.test(tag) && groups?.get(tag)?.length === 1);
}

/**
 * 24.5: the rows with the dials of single-member groups moved onto the member,
 * and the other groups' rows gone. Rows that carry `now` (an agent with a
 * clash_api credits the selected member itself) are left to `linkRows`.
 */
function attributeGroups(links: ChainLinkStat[] | undefined, groups: ChainGroups | undefined, movesGroupDials: boolean): ChainLinkStat[] {
  const rows = (links ?? []).map((r) => ({ ...r }));
  const by = new Map(rows.map((r) => [r.tag, r]));
  const isGroupRow = (r: ChainLinkStat): boolean => r.group === undefined && r.now === undefined && isPlainGroup(r.tag, groups);
  /** The leg a group's dials belong to: reached through single members only. */
  const legOf = (tag: string): string | undefined => {
    let at = tag;
    for (let hop = 0; hop < 4 && isPlainGroup(at, groups); hop++) {
      const members = groups?.get(at);
      if (members?.length !== 1) return undefined;
      at = members[0]!;
    }
    return isPlainGroup(at, groups) ? undefined : at;
  };
  for (const r of [...rows]) {
    if (!isGroupRow(r) || r.failedDials2m <= 0) continue;
    const target = legOf(r.tag);
    if (target === undefined) continue;
    const t = by.get(target);
    // 25.4: an agent that already credits a one-member group's dials to its member (`chain-failover-2`, 24.2
    // parseSingles) reports the member's row with them in it: adding the group's again counted each failed dial
    // twice. An older agent leaves them on the group, as other failures than the member's own: summed (24.5).
    if (t) {
      if (!movesGroupDials) t.failedDials2m += r.failedDials2m;
    } else {
      const made: ChainLinkStat = { tag: target, failedDials2m: r.failedDials2m };
      rows.push(made);
      by.set(target, made);
    }
  }
  return rows.filter((r) => !isGroupRow(r));
}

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

/** The agent's verdict, where it gives one: `unknown` (24.2) is no data. */
function verdictOf(r: ChainLinkStat | undefined): 'up' | 'down' | undefined {
  return r?.health === 'up' || r?.health === 'down' ? r.health : undefined;
}

function overThreshold(r: ChainLinkStat | undefined, th: LinkThresholds): boolean {
  if (!r) return false;
  // 24.2: `unknown` is no data (the agent has no good probe yet), not a verdict: the counters decide.
  const v = verdictOf(r);
  if (v !== undefined) return v === 'down';
  return r.failedDials2m >= th.dials || (r.consecutiveFails !== undefined && r.consecutiveFails >= th.probes);
}

/** No sign of failure: few failed dials and no failed probe (an absent count is unknown, not a fail). */
function quietReading(r: ChainLinkStat | undefined, th: LinkThresholds): boolean {
  if (!r) return true;
  return r.failedDials2m < th.recoverDials && (r.consecutiveFails === undefined || r.consecutiveFails === 0);
}

/** A down link's next step on a quiet poll: the stretch it has been quiet for, and whether that is enough. */
function quietStep(before: ChainLinkState, th: LinkThresholds, nowIso: string): { n: number; since: string; recovered: boolean } {
  const n = (before.recovering ?? 0) + 1;
  const since = before.recovering ? (before.quietSince ?? nowIso) : nowIso;
  const held = Date.parse(nowIso) - Date.parse(since) >= th.holdSec * 1000;
  return { n, since, recovered: n >= LINK_RECOVER_POLLS && (held || !Number.isFinite(Date.parse(since))) };
}

/** One poll's worth of derivation. `chain` is the agent's block of a poll that answered. */
export function deriveLinkStates(
  stored: readonly ChainLinkState[] | null | undefined,
  chain: Pick<ChainStatus, 'running' | 'links'>,
  th: LinkThresholds,
  nowIso: string,
  groups?: ChainGroups,
  /** 25.4: the node's `agent_features`; with `chain-failover-2` the agent has moved a one-member group's dials onto the member. */
  agentFeatures?: readonly string[],
): LinkDerivation {
  // A group is not a link, and what was stored for one (before 24.5) goes quietly.
  const prev = new Map((stored ?? []).filter((s) => !isPlainGroup(s.tag, groups) || s.group !== undefined).map((s) => [s.tag, s]));
  // A chain that is not running says nothing about its links.
  if (!chain.running) return { states: [...prev.values()], changes: [] };

  const listed = attributeGroups(chain.links, groups, agentFeatures?.includes(AGENT_FEATURE_CHAIN_FAILOVER_2) === true);
  const rows = linkRows(listed);
  // 23.8: the selector groups that stand off their first member.
  const away = new Map<string, { switchedAt?: string }>();
  for (const g of listed) {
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
      // 23.8: the agent's `up` is a verdict, not a quiet sample: it has already
      // held the member through its own return window, so it is taken at once.
      const verdictUp = verdictOf(r) === 'up';
      // Not down and not quiet (a count wavering between the two thresholds):
      // it stays down and the quiet stretch starts over.
      if (!verdictUp && !quietReading(r, th)) {
        states.push({ ...head, state: 'down', since: before.since, ...snapshot });
        continue;
      }
      const q = quietStep(before, th, nowIso);
      if (verdictUp || q.recovered) {
        states.push({ ...head, state: 'up', since: nowIso, ...snapshot });
        changes.push({ tag, ...(r.group ? { group: r.group } : {}), to: 'up', failedDials2m: r.failedDials2m, ...(r.consecutiveFails !== undefined ? { consecutiveFails: r.consecutiveFails } : {}) });
      } else {
        states.push({ ...head, state: 'down', since: before.since, recovering: q.n, quietSince: q.since, ...snapshot });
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

  // Stored links the agent no longer lists: quiet by definition.
  for (const before of prev.values()) {
    if (rows.has(before.tag)) continue;
    if (before.state !== 'down') continue; // an up link that vanished is just gone (a cascade edited)
    const q = quietStep(before, th, nowIso);
    if (q.recovered) {
      changes.push({ tag: before.tag, ...(before.group ? { group: before.group } : {}), to: 'up', failedDials2m: 0 });
    } else {
      states.push({ tag: before.tag, ...(before.group ? { group: before.group } : {}), state: 'down', since: before.since, recovering: q.n, quietSince: q.since, failedDials2m: 0 });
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

/** JSON with the keys of every object in order: jsonb hands a row back with its keys re-ordered, which is no change. */
function canonical(v: unknown): string {
  const sort = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(sort)
      : x && typeof x === 'object'
        ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, val]) => [k, sort(val)]))
        : x;
  return JSON.stringify(sort(v));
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
  if (canonical(strip(stored)) !== canonical(strip(fresh))) return true;
  if (!fresh.linkStates || fresh.linkStates.length === 0) return false;
  const at = Date.parse(stored.linksObservedAt ?? '');
  return !Number.isFinite(at) || nowMs - at >= LINKS_HEARTBEAT_MS;
}

/** `linkAlerts` and the link thresholds as the operator set them; unset or unreadable = the defaults. */
export function linkSettingsOf(rows: { key: string; value: unknown }[]): { alerts: boolean; thresholds: LinkThresholds } {
  const by = new Map(rows.map((r) => [r.key, r.value]));
  const int = (v: unknown, min: number, max: number): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
  const dials = int(by.get('linkDownDials'), 1, LINK_DOWN_DIALS_MAX) ?? LINK_DOWN_DIALS_DEFAULT;
  return {
    alerts: by.get('linkAlerts') !== false,
    thresholds: {
      dials,
      probes: int(by.get('linkDownProbes'), 1, LINK_DOWN_PROBES_MAX) ?? LINK_DOWN_PROBES_DEFAULT,
      recoverDials: int(by.get('linkRecoverDials'), 1, LINK_DOWN_DIALS_MAX) ?? linkRecoverDialsDefault(dials),
      holdSec: int(by.get('linkRecoverHold'), 0, LINK_RECOVER_HOLD_MAX) ?? LINK_RECOVER_HOLD_DEFAULT,
    },
  };
}

export async function linkSettings(): Promise<ReturnType<typeof linkSettingsOf>> {
  return linkSettingsOf(
    await prisma.appSetting.findMany({
      where: { key: { in: ['linkAlerts', 'linkDownDials', 'linkDownProbes', 'linkRecoverDials', 'linkRecoverHold'] } },
      select: { key: true, value: true },
    }),
  );
}

/**
 * The cascades a chain tag of this node belongs to (`out-d<tag>…`: the direction tag of a link out of this node),
 * each with the step: this node and the node(s) the link leads to (24.5, so an alert says where, not only which).
 */
export async function cascadesOfLink(nodeId: string, tag: string): Promise<{ id: string; name: string; step?: string }[]> {
  const m = /^out-d(\d+)/.exec(tag);
  if (!m) return [];
  const rows = await prisma.cascadeLink.findMany({
    where: { fromNodeId: nodeId, directionTag: Number(m[1]) },
    select: {
      cascade: { select: { id: true, name: true } },
      fromNode: { select: { name: true } },
      toNode: { select: { name: true } },
    },
  });
  const seen = new Map<string, { name: string; from: string; to: Set<string> }>();
  for (const r of rows) {
    const e = seen.get(r.cascade.id) ?? { name: r.cascade.name, from: r.fromNode.name, to: new Set<string>() };
    e.to.add(r.toNode.name);
    seen.set(r.cascade.id, e);
  }
  return [...seen].map(([id, e]) => ({ id, name: e.name, step: `${e.from} -> ${[...e.to].sort().join(', ')}` }));
}

/**
 * 24.5: `linkAlerts` went from off to on. The state of the links was kept all
 * along, so a link that is already down would never produce a transition: it
 * is announced now, once each.
 */
export async function announceDownLinks(): Promise<number> {
  const nodes = await prisma.node.findMany({ where: { chainStatus: { not: Prisma.DbNull } }, select: { id: true, name: true, chainStatus: true } });
  let sent = 0;
  for (const n of nodes) {
    const down = ((n.chainStatus as StoredChainStatus | null)?.linkStates ?? []).filter((l) => l.state === 'down');
    for (const l of down) {
      eventBus.emit('cascade.link-changed', {
        nodeId: n.id,
        nodeName: n.name,
        tag: l.tag,
        ...(l.group ? { group: l.group } : {}),
        state: 'down',
        failedDials2m: l.failedDials2m ?? 0,
        ...(l.consecutiveFails !== undefined ? { consecutiveFails: l.consecutiveFails } : {}),
        cascades: await cascadesOfLink(n.id, l.tag).catch(() => []),
      });
      sent++;
    }
  }
  return sent;
}
