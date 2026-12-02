import { GEO_AUTO_ROLLOUT_WINDOW } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import { eventBus } from '../../lib/infra/event-bus.js';
import { getLogger } from '../../lib/infra/logger.js';
import { escapeMarkdown, notifyTelegramAsync } from '../../lib/notify/telegram-notify.js';
import { minuteOfDayIn } from '../../lib/util/time-zone.js';
import { getPanelTimezone } from '../settings/settings.service.js';
import { listGeoSets, rollout, rolloutPlan } from './geo-sets.service.js';

/**
 * 22.4: the rollout an operator used to run from a timer of their own
 * (`rolloutPlan`, skip on breaks, `rollout`), done by the panel. A set with
 * `autoRollout` whose nodes are behind, inside its window, is planned; a plan
 * that breaks nothing is rolled out, a plan that breaks rules is not, and the
 * operator hears of that once per version (Telegram and the webhook event).
 */

/**
 * Whether the wall clock of `tz` at `now` is inside `window` (`HH:MM-HH:MM`,
 * start included, end excluded; `22:00-06:00` crosses midnight). null or a
 * malformed window = no restriction.
 */
export function inRolloutWindow(window: string | null, now: Date, tz: string): boolean {
  if (window === null || !GEO_AUTO_ROLLOUT_WINDOW.test(window)) return true;
  const minutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const start = minutes(window.slice(0, 5));
  const end = minutes(window.slice(6));
  const t = minuteOfDayIn(now, tz);
  if (start === end) return true;
  return start < end ? t >= start && t < end : t >= start || t < end;
}

export interface AutoRolloutResult {
  rolledOut: string[];
  blocked: string[];
}

/** One tick of the `geo-auto-rollout` cron job. `now` and `timezone` are for tests. */
export async function runGeoAutoRollout(now = new Date(), timezone?: string): Promise<AutoRolloutResult> {
  const out: AutoRolloutResult = { rolledOut: [], blocked: [] };
  const sets = (await listGeoSets()).filter((s) => s.autoRollout && s.status === 'verified' && s.current && s.nodes.behind > 0);
  if (sets.length === 0) return out;
  const tz = timezone ?? (await getPanelTimezone());
  const log = getLogger();
  for (const s of sets) {
    if (!inRolloutWindow(s.autoRolloutWindow, now, tz)) continue;
    try {
      const plan = await rolloutPlan(s.id);
      if (plan.breaks.length > 0) {
        out.blocked.push(s.name);
        const row = await prisma.geoSet.findUnique({ where: { id: s.id }, select: { autoRolloutNotified: true } });
        if (row?.autoRolloutNotified === plan.version) continue;
        await prisma.geoSet.update({ where: { id: s.id }, data: { autoRolloutNotified: plan.version } });
        const breaks = plan.breaks.map((b) => ({ entry: b.entry, uses: b.uses.length }));
        log.warn(`[geo] auto rollout of "${s.name}" ${plan.version} not sent: rules name tags it lacks (${breaks.map((b) => b.entry).join(', ')})`);
        notifyTelegramAsync(
          `⚠️ *Geo set not rolled out automatically*\nset: \`${escapeMarkdown(s.name)}\`\nversion: \`${escapeMarkdown(plan.version)}\`\n` +
            `rules name tags the new version lacks: ${escapeMarkdown(breaks.map((b) => b.entry).join(', '))}\n` +
            'Fix the rules or roll out by hand from the geo screen.',
        );
        eventBus.emit('geo.autoRolloutBlocked', { geoSetId: s.id, geoSetName: s.name, version: plan.version, breaks });
        continue;
      }
      const r = await rollout(s.id, plan.version);
      await prisma.geoSet.update({ where: { id: s.id }, data: { autoRolloutNotified: null } });
      out.rolledOut.push(s.name);
      log.info(`[geo] auto rollout of "${s.name}" ${plan.version}: ${r.nodes} node(s) pushed, ${r.pinsMoved} pin(s) moved`);
    } catch (err) {
      // The set moved under the tick (stale, breaks): the next tick plans again.
      log.warn(`[geo] auto rollout of "${s.name}" failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}
