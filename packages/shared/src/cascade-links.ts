/**
 * How many node-to-node links a cascade shape needs, and the ceiling on them.
 *
 * Every pair of nodes on adjacent steps is one link with its own listener and
 * its own secret, so pools multiply: two entries in front of three transits is
 * six links before a single direction is counted.
 *
 * It lives here because the server and the cascade editor both need the same
 * number. The editor used to count `entries x directions`, which ignores
 * transits and counts a direction holding four nodes as one: eight entries,
 * eight transits and two directions of eight is 16 by that arithmetic and 192
 * by the server's, so the editor passed shapes the save refused.
 */

/**
 * Ceiling on the total. Not a storage limit: each link is a listener and a
 * credential on a real node, and the fleet has to stay operable.
 */
export const MAX_CASCADE_LINKS = 64;

/** 23.3: backup links of one step of a cascade, at most this many. */
export const MAX_BACKUP_LINKS = 3;

/**
 * 23.3: the port the receiving node listens on for the backup link of `rank`
 * (1..MAX_BACKUP_LINKS) on `step`: 24000 + 10 * rank + step. Clear of the
 * primary links (24000 + step), the chain's clash_api (25001), the socks
 * hand-offs (26000+) and the tunnels (27000+).
 */
export function backupLinkPort(rank: number, step: number): number {
  return 24000 + 10 * rank + step;
}

/** 23.3: the probe interval of the chain's groups, a duration like `30s`, `1m`, `5m` (a panel setting). */
export const CHAIN_PROBE_INTERVAL_PATTERN = /^[1-9]\d{0,3}[smh]$/;
/** 23.3: ceiling of the chain's probe tolerances, ms. */
export const CHAIN_TOLERANCE_MAX_MS = 5000;

/** 23.8: seconds a primary link must be healthy in a row before the agent returns the group to it (`linkReturnAfter`). */
export const LINK_RETURN_AFTER_DEFAULT = 180;
export const LINK_RETURN_AFTER_MAX = 86400;
/** 24.3: how many probes in a row the agent counts toward the return (`linkReturnProbes`, 1..20, 3 when unset), and the cap of its back-off, in intervals (`linkReturnBackoffMax`, 1..16, 4). */
export const LINK_RETURN_PROBES_DEFAULT = 3;
export const LINK_RETURN_PROBES_MAX = 20;
export const LINK_RETURN_BACKOFF_MAX_DEFAULT = 4;
export const LINK_RETURN_BACKOFF_MAX_MAX = 16;
/** 24.3: seconds the agent waits for a changed chain before it rolls back (`chainRollbackSec`, 5..120, the agent caps it as its Apply blocks the push while it verifies; unset: not sent, an agent with `chain-rollback-2` takes 45, an older one 15). */
export const CHAIN_ROLLBACK_SEC_MIN = 5;
export const CHAIN_ROLLBACK_SEC_MAX = 120;
export const CHAIN_ROLLBACK_SEC_AGENT_DEFAULT = 45;
/** 24.3: the probe interval is 5 s .. 1 h, and the return time at least twice of it. */
export const CHAIN_PROBE_INTERVAL_MIN_SEC = 5;
export const CHAIN_PROBE_INTERVAL_MAX_SEC = 3600;
export const CHAIN_PROBE_INTERVAL_DEFAULT_SEC = 60;
/** 24.3: the feature an agent reports in /healthz `features` when it applies `failover` and `rollbackSec` without restarting sing-box. */
export const AGENT_FEATURE_CHAIN_FAILOVER_2 = 'chain-failover-2';
/** 24.1: the agent puts the previous accepted chain block back when the new one does not come up (`chain.rolledBack`). */
export const AGENT_FEATURE_CHAIN_ROLLBACK = 'chain-rollback';
/** 26.1: `POST /chain/retry {key}` takes a refused chain block off the agent's refusal list; `/healthz chain.refused` lists them. */
export const AGENT_FEATURE_CHAIN_RETRY = 'chain-retry';
/** 25.1: a refused chain block is remembered on disk, the window is 45 s, the 500 ADAPTER_FAILED body says `chainRefused` / `chainRolledBack`. */
export const AGENT_FEATURE_CHAIN_ROLLBACK_2 = 'chain-rollback-2';

/** 24.3: a probe interval (`30s`, `1m`, `2h`) in seconds; NaN when it is not one. */
export function chainProbeIntervalSeconds(interval: string): number {
  const m = /^([1-9]\d{0,3})([smh])$/.exec(interval);
  if (!m) return Number.NaN;
  return Number(m[1]) * (m[2] === 'h' ? 3600 : m[2] === 'm' ? 60 : 1);
}

/**
 * 24.3: `linkReturnAfter >= 2 x chainProbeInterval`, on the EFFECTIVE values (null/undefined = the default).
 * Returns the smallest return time the interval allows when the pair breaks the rule, otherwise null.
 */
export function linkReturnAfterTooShort(interval: string | null | undefined, returnAfterSec: number | null | undefined): number | null {
  const sec = interval ? chainProbeIntervalSeconds(interval) : CHAIN_PROBE_INTERVAL_DEFAULT_SEC;
  const every = Number.isFinite(sec) ? sec : CHAIN_PROBE_INTERVAL_DEFAULT_SEC;
  const back = returnAfterSec ?? LINK_RETURN_AFTER_DEFAULT;
  return back < 2 * every ? 2 * every : null;
}
/** 23.8: how long a probe of a member may take, ms, before the agent counts it failed. */
export const CHAIN_FAILOVER_PROBE_TIMEOUT_MS = 5000;

/** 23.4: failed dials in the agent's two-minute window at which a link counts as down (a panel setting `linkDownDials`). */
export const LINK_DOWN_DIALS_DEFAULT = 100;
/** 23.4: failed probes in a row at which a link counts as down (`linkDownProbes`). */
export const LINK_DOWN_PROBES_DEFAULT = 3;
export const LINK_DOWN_DIALS_MAX = 100000;
export const LINK_DOWN_PROBES_MAX = 100;
/** 23.4: polls in a row under the thresholds before a down link is up again. */
export const LINK_RECOVER_POLLS = 2;
/** 24.5: seconds without a sign of failure before a down link is up again (`linkRecoverHold`, 0..3600). */
export const LINK_RECOVER_HOLD_DEFAULT = 120;
export const LINK_RECOVER_HOLD_MAX = 3600;
/** 24.5: failed dials below which a down link may start to recover (`linkRecoverDials`); null = a quarter of `linkDownDials`. */
export function linkRecoverDialsDefault(downDials: number): number {
  return Math.max(1, Math.ceil(downDials / 4));
}

/** The only part of a step this counter reads. */
export interface CascadeStepNodes {
  nodeIds: readonly (string | null | undefined)[];
  /**
   * 23.3: the backup links of the leg out of this step. Each one is one more
   * link per pair of nodes. A direction that names none (null/absent) takes the
   * last position's, as it takes its cell.
   */
  backupLinks?: readonly unknown[] | null | undefined;
}

/**
 * Links needed by `positions` (entry first, then transits, in order) fanning
 * out to `directions`. A direction without nodes costs nothing.
 *
 * Empty ids are not counted: a form draft carries a blank row for the picker
 * the operator has not filled yet, and counting it would make the number jump
 * the moment a row appears.
 */
export function countCascadeLinks(
  positions: readonly CascadeStepNodes[],
  directions: readonly CascadeStepNodes[],
): number {
  const size = (s: CascadeStepNodes): number => s.nodeIds.filter(Boolean).length;
  const perPair = (b: readonly unknown[] | null | undefined): number => 1 + (b?.length ?? 0);

  let total = 0;
  for (let i = 0; i < positions.length - 1; i += 1) {
    total += size(positions[i]!) * size(positions[i + 1]!) * perPair(positions[i]!.backupLinks);
  }
  const last = positions[positions.length - 1];
  if (last) {
    for (const d of directions) total += size(last) * size(d) * perPair(d.backupLinks ?? last.backupLinks);
  }
  return total;
}
