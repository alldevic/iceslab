import {
  CHAIN_PROBE_INTERVAL_PATTERN,
  CHAIN_ROLLBACK_SEC_MAX,
  CHAIN_ROLLBACK_SEC_MIN,
  CHAIN_TOLERANCE_MAX_MS,
  LINK_RETURN_AFTER_MAX,
  LINK_RETURN_BACKOFF_MAX_MAX,
  LINK_RETURN_PROBES_MAX,
} from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import type { ChainProbe } from './chain.config.js';

/**
 * 23.3: how the chain's `urltest` groups probe and choose, as the operator set
 * it in the panel settings. Four keys, every one optional:
 *   chainProbeInterval     how often a member is probed (`30s`, `1m`, `5m`);
 *   chainProbeTolerance    ms a member must beat the chosen one by, groups with no backup;
 *   chainBackupTolerance   the same for a group that holds a backup link (300);
 *   linkReturnAfter        seconds a primary must be healthy before the agent returns a group to it (180);
 *   linkReturnProbes, linkReturnBackoffMax, chainRollbackSec  24.3: sent to the agent only when set.
 * An unset or unreadable key is the constant of before, so a panel nobody
 * touched renders the chain byte for byte as it did.
 */
/** The settings keys the chain block is drawn from. */
export const CHAIN_PROBE_SETTING_KEYS = [
  'chainProbeInterval',
  'chainProbeTolerance',
  'chainBackupTolerance',
  'linkReturnAfter',
  'linkReturnProbes',
  'linkReturnBackoffMax',
  'chainRollbackSec',
] as const;

export function chainProbeOf(rows: { key: string; value: unknown }[]): ChainProbe | undefined {
  const by = new Map(rows.map((r) => [r.key, r.value]));
  const interval = by.get('chainProbeInterval');
  const tolerance = by.get('chainProbeTolerance');
  const backup = by.get('chainBackupTolerance');
  const back = by.get('linkReturnAfter');
  const within = (v: unknown, min: number, max: number): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
  const probes = within(by.get('linkReturnProbes'), 1, LINK_RETURN_PROBES_MAX);
  const backoff = within(by.get('linkReturnBackoffMax'), 1, LINK_RETURN_BACKOFF_MAX_MAX);
  const rollback = within(by.get('chainRollbackSec'), CHAIN_ROLLBACK_SEC_MIN, CHAIN_ROLLBACK_SEC_MAX);
  const ms = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= CHAIN_TOLERANCE_MAX_MS ? v : undefined;
  const out: ChainProbe = {
    ...(typeof interval === 'string' && CHAIN_PROBE_INTERVAL_PATTERN.test(interval) ? { interval } : {}),
    ...(ms(tolerance) !== undefined ? { toleranceMs: ms(tolerance)! } : {}),
    ...(ms(backup) !== undefined ? { backupToleranceMs: ms(backup)! } : {}),
    ...(typeof back === 'number' && Number.isInteger(back) && back >= 1 && back <= LINK_RETURN_AFTER_MAX ? { returnAfterSec: back } : {}),
    ...(probes !== undefined ? { returnProbes: probes } : {}),
    ...(backoff !== undefined ? { returnBackoffMax: backoff } : {}),
    ...(rollback !== undefined ? { rollbackSec: rollback } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function chainProbeSettings(): Promise<ChainProbe | undefined> {
  return chainProbeOf(
    await prisma.appSetting.findMany({
      where: { key: { in: [...CHAIN_PROBE_SETTING_KEYS] } },
      select: { key: true, value: true },
    }),
  );
}
