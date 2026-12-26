import type { FastifyReply } from 'fastify';
import type { RoutingPresetId } from '@iceslab/shared';
import { expandExtLists, hasExtEntries } from '../geo-sets/geo-ext-lists.js';
import { geositeCategories } from '../geo-sets/geo-preset-inline.js';
import { selfHostedGeo } from '../geo-sets/geo-self-host.js';
import type { ResolvedPreset } from '../routing-presets/routing-presets.resolve.js';
import { getSubscriptionSettings } from '../settings/settings.service.js';
import { presetInForce } from './subscription.preset-in-force.js';
import { buildV2raytunRouting, geositeTagsOf } from './subscription.v2raytun-routing.js';

interface Log {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

/**
 * The `routing` header of a plain subscription, for v2rayTun alone and only
 * when the operator turned it on. Never fails the answer: the links are what
 * the client came for.
 */
export async function setV2raytunRouting(
  reply: FastifyReply,
  log: Log,
  userAgent: string | null,
  asked: RoutingPresetId | undefined,
  subscription: { userPreset: ResolvedPreset | null; squadPreset: ResolvedPreset | null },
): Promise<void> {
  if (!userAgent || !/v2raytun/i.test(userAgent)) return;
  try {
    const settings = await getSubscriptionSettings();
    if (!settings.v2raytunRouting) return;
    const preset = await presetInForce(asked, subscription, settings);
    let lists = settings.customDomainLists;
    if (lists && hasExtEntries(lists)) lists = await expandExtLists(lists, await selfHostedGeo(), log);
    const built = buildV2raytunRouting({
      name: settings.profileTitle ?? settings.brandName ?? 'Subscription',
      directTag: settings.v2raytunRouting,
      lists,
      preset,
      categories: await geositeCategories(geositeTagsOf(lists, preset)),
    });
    // `fresh` is a build from content not seen before: said once, not per fetch.
    if (built.fresh && built.skipped.length > 0) {
      log.warn(
        { entries: built.skipped.slice(0, 20), count: built.skipped.length },
        'subscription: v2rayTun routing: entries the app cannot be given (no geo data for them), left out',
      );
    }
    if (built.header !== null) reply.header('routing', built.header);
    else if (built.fresh) {
      log.warn(
        { bytes: built.bytes, limit: built.limit },
        'subscription: v2rayTun routing: the domain lists do not fit the header, sent without it',
      );
    }
  } catch (err) {
    log.warn({ err }, 'subscription: v2rayTun routing: not built, sent without the header');
  }
}
