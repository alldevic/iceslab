import { CHAIN_PROBE_INTERVAL_PATTERN, CHAIN_TOLERANCE_MAX_MS, LINK_RETURN_AFTER_MAX } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import type { ChainProbe } from './chain.config.js';

/**
 * 23.3: how the chain's `urltest` groups probe and choose, as the operator set
 * it in the panel settings. Four keys, every one optional:
 *   chainProbeInterval     how often a member is probed (`30s`, `1m`, `5m`);
 *   chainProbeTolerance    ms a member must beat the chosen one by, groups with no backup;
 *   chainBackupTolerance   the same for a group that holds a backup link (300);
 *   linkReturnAfter        seconds a primary must be healthy before the agent returns a group to it (180).
 * An unset or unreadable key is the constant of before, so a panel nobody
 * touched renders the chain byte for byte as it did.
 */
export function chainProbeOf(rows: { key: string; value: unknown }[]): ChainProbe | undefined {
  const by = new Map(rows.map((r) => [r.key, r.value]));
  const interval = by.get('chainProbeInterval');
  const tolerance = by.get('chainProbeTolerance');
  const backup = by.get('chainBackupTolerance');
  const back = by.get('linkReturnAfter');
  const ms = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= CHAIN_TOLERANCE_MAX_MS ? v : undefined;
  const out: ChainProbe = {
    ...(typeof interval === 'string' && CHAIN_PROBE_INTERVAL_PATTERN.test(interval) ? { interval } : {}),
    ...(ms(tolerance) !== undefined ? { toleranceMs: ms(tolerance)! } : {}),
    ...(ms(backup) !== undefined ? { backupToleranceMs: ms(backup)! } : {}),
    ...(typeof back === 'number' && Number.isInteger(back) && back >= 1 && back <= LINK_RETURN_AFTER_MAX ? { returnAfterSec: back } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function chainProbeSettings(): Promise<ChainProbe | undefined> {
  return chainProbeOf(
    await prisma.appSetting.findMany({
      where: { key: { in: ['chainProbeInterval', 'chainProbeTolerance', 'chainBackupTolerance', 'linkReturnAfter'] } },
      select: { key: true, value: true },
    }),
  );
}
