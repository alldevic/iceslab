import type { RoutingPresetId } from '@iceslab/shared';
import { loadDefaultPreset } from '../routing-presets/routing-presets.default.js';
import type { ResolvedPreset } from '../routing-presets/routing-presets.resolve.js';
import type { SubscriptionSettings } from '../settings/settings.service.js';

/**
 * The routing preset a subscription answer is built with: `?routing=`, then the
 * user's, then the squads', then the panel default. One copy for the full-config
 * formats and the v2rayTun header.
 */
export async function presetInForce(
  asked: RoutingPresetId | undefined,
  subscription: { userPreset: ResolvedPreset | null; squadPreset: ResolvedPreset | null },
  settings: Pick<SubscriptionSettings, 'defaultPresetId' | 'routingPreset'>,
): Promise<ResolvedPreset> {
  return (
    (asked ? { kind: 'builtin', id: asked } : null) ??
    subscription.userPreset ??
    subscription.squadPreset ??
    (await loadDefaultPreset(settings.defaultPresetId)) ??
    { kind: 'builtin', id: settings.routingPreset }
  );
}
