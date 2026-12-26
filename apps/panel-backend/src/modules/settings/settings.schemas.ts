import { z } from 'zod';
import {
  CHAIN_PROBE_INTERVAL_PATTERN,
  CHAIN_PROBE_INTERVAL_MAX_SEC,
  CHAIN_PROBE_INTERVAL_MIN_SEC,
  CHAIN_ROLLBACK_SEC_MAX,
  CHAIN_ROLLBACK_SEC_MIN,
  LINK_RETURN_BACKOFF_MAX_MAX,
  LINK_RETURN_PROBES_MAX,
  chainProbeIntervalSeconds,
  CHAIN_TOLERANCE_MAX_MS,
  LINK_RETURN_AFTER_MAX,
  LINK_DOWN_DIALS_MAX,
  LINK_DOWN_PROBES_MAX,
  LINK_RECOVER_HOLD_MAX,
  DEFAULT_FORMAT_NAMES,
  GEO_SET_NAME,
  ROUTING_PRESET_IDS,
} from '@iceslab/shared';
import { headerSafeUrl } from '../../lib/util/header-url.js';
import { isValidTimeZone } from '../../lib/util/time-zone.js';
import { DnsRulesSchema } from '../routing-presets/routing-presets.dns.js';

/**
 * The body of `PUT /api/settings`. Its own file, away from the routes, so the
 * panel's tests can load it without fastify, prisma and redis (milestone 17.5).
 * The key table and what each key means: the comment above PUBLIC_KEYS in
 * settings.routes.ts.
 */

export const UpdateSettingsSchema = z.object({
  brandName: z.string().min(1).max(64).optional(),
  subscriptionProfileTitle: z.string().min(1).max(128).nullable().optional(),
  subscriptionUpdateIntervalHours: z.number().int().min(1).max(168).optional(),
  // A-168: stored in the form a header carries (punycode host, percent-
  // encoded path and query), so the value the operator sees back is the one
  // clients get. The 255 cap is checked on that form.
  subscriptionSupportUrl: z
    .string()
    .url()
    .transform((v, ctx) => {
      const safe = headerSafeUrl(v);
      if (!safe) {
        ctx.addIssue({ code: 'custom', message: 'not a URL an HTTP header can carry' });
        return z.NEVER;
      }
      return safe;
    })
    .pipe(z.string().max(255))
    .nullable()
    .optional(),
  subscriptionAnnounceTemplate: z.string().max(512).nullable().optional(),
  subscriptionRoutingPreset: z.enum(ROUTING_PRESET_IDS).optional(),
  // 19.15: an own preset as the panel default (its id), or null for none. Stronger
  // than subscriptionRoutingPreset when set; the route checks the preset exists.
  subscriptionDefaultPresetId: z.uuid().nullable().optional(),
  // Entry pool cap. 0 = hand out every node the subscriber is entitled to,
  // which is the default and what an operator expects after deploying a
  // profile to a node. See SubscriptionSettings.entryPoolSize.
  subscriptionEntryPoolSize: z.number().int().min(0).max(64).optional(),
  // TLS-fragment - split the client's outgoing ClientHello so SNI-based DPI
  // (RU TSPU / RKN) cannot cleanly match the handshake. Xray JSON format only.
  subscriptionTlsFragment: z.boolean().optional(),
  // The `routing` response header for v2rayTun (plain links only): the outbound
  // tag that app's core takes for "direct"; null = no header. Its own examples
  // disagree (`freedom`, `direct`), so the operator picks after trying a phone.
  subscriptionV2raytunRouting: z.enum(['freedom', 'direct']).nullable().optional(),
  // R3-b - raw custom xray routing rules (array of rule objects), or null to
  // clear. Applied to xray/xkeen subscription output ahead of the preset.
  subscriptionCustomRoutingRules: z
    .array(z.record(z.string(), z.unknown()))
    .max(50)
    .nullable()
    .optional(),
  // R3 - operator-defined custom domain lists (direct/proxy/block), or null to
  // clear. Emitted into xray/xkeen + clash routing rules ahead of the preset.
  subscriptionCustomDomainLists: z
    .object({
      direct: z.array(z.string().min(1).max(253)).max(500).optional(),
      proxy: z.array(z.string().min(1).max(253)).max(500).optional(),
      block: z.array(z.string().min(1).max(253)).max(500).optional(),
    })
    .nullable()
    .optional(),
  // Stage 19: panel-wide "names -> DNS server" rules, added to every preset
  // (a rule of the preset with the same name wins). The same schema and the
  // same checks as a preset's dnsRules; names, servers and geo tags are checked
  // in the route (the refusal carries a code and the entries).
  subscriptionDnsRules: DnsRulesSchema.nullable().optional(),
  // Subscription landing-page default language. The panel's LanguageSwitcher
  // mirrors its UI language here so the human /sub page defaults to the same
  // language the operator runs the panel in. The page also carries an in-page
  // RU/EN selector (?lang=) that overrides per visitor, so this is the default,
  // not a hard lock.
  defaultLocale: z.enum(['ru', 'en']).optional(),
  // What the bare link hands a client that asked for nothing: no ?format=, no
  // user-agent rule, no JSON in Accept. Was hard-coded to `plain`.
  // From the shared list: the frontend's selector reads the same one, so the
  // screen cannot offer a value this refuses. The refusal names the value,
  // because "Invalid enum" about a field the operator did not type by hand is
  // a message with nothing in it.
  subscriptionDefaultFormat: z
    .enum(DEFAULT_FORMAT_NAMES, {
      message: `not a format the bare link can default to. Available: ${DEFAULT_FORMAT_NAMES.join(', ')}`,
    })
    .optional(),
  // One line per server, or one line per server-and-protocol. See
  // SubscriptionSettings.linkShape for the collapsing rule.
  subscriptionLinkShape: z.enum(['per-node', 'per-exit']).optional(),
  // The operator's own wording for a subscription that is not in force. One
  // setting rather than six keys: they are written on one screen, saved by one
  // button and read together. An absent state, or an absent language inside
  // one, means the page's built-in text.
  subscriptionDeadTexts: z
    .object({
      expired: z.object({ ru: z.string().max(400), en: z.string().max(400) }).partial().optional(),
      limited: z.object({ ru: z.string().max(400), en: z.string().max(400) }).partial().optional(),
      disabled: z.object({ ru: z.string().max(400), en: z.string().max(400) }).partial().optional(),
    })
    .nullable()
    .optional(),
  // Host only, no scheme and no path: `nw.example.com`. A scheme is stripped
  // on read rather than rejected here, because an operator pasting a URL is
  // the expected mistake, not a malformed request.
  subscriptionWgDns: z
    .array(z.union([z.ipv4(), z.ipv6()], { message: 'not an IP address' }))
    .max(4)
    .nullable()
    .optional(),
  subscriptionWgDropIpv6: z.boolean().optional(),
  // Whether a wg tunnel nobody has used yet is listed among a buyer's devices
  // in the Remnawave-compatible API. Tunnels are issued up front, one per
  // device the limit allows, so an untouched one is a slot, not a device: off
  // by default. On, the slots show too (the support case "I downloaded the
  // config and nothing appeared"). Stored under this name, not subscription*:
  // it is read by the facade, not by a subscription render.
  wgShowUnusedTunnels: z.boolean().optional(),
  // 22.4: the clock the panel reads a time window by (the window of an
  // automatic geo rollout). IANA name, `UTC` when unset; null clears it.
  panelTimezone: z
    .string()
    .min(1)
    .max(64)
    .refine(isValidTimeZone, { message: 'not an IANA time zone (for example Europe/Moscow or UTC)' })
    .nullable()
    .optional(),
  // 22.2: the geo sets `geosite:<tag>` and `geoip:<tag>` mean; the built-in
  // ones (`geosite`, `geoip`) unless picked. The route checks the sets; null
  // goes back to the built-in ones.
  geoCategorySource: z
    .object({
      geosite: z.string().regex(GEO_SET_NAME, 'a geo set name'),
      geoip: z.string().regex(GEO_SET_NAME, 'a geo set name'),
    })
    .nullable()
    .optional(),
  // 23.3: how the chain's groups probe and choose. Unset = the built-in values
  // (1m, 50 ms, and 300 ms for a group with a backup link); null clears one.
  // Reaches a node with its next chain push.
  chainProbeInterval: z
    .string()
    .regex(CHAIN_PROBE_INTERVAL_PATTERN, { message: 'a duration like 30s, 1m or 5m' })
    .refine(
      (v) => {
        const sec = chainProbeIntervalSeconds(v);
        return sec >= CHAIN_PROBE_INTERVAL_MIN_SEC && sec <= CHAIN_PROBE_INTERVAL_MAX_SEC;
      },
      { message: 'between 5s and 1h' },
    )
    .nullable()
    .optional(),
  chainProbeTolerance: z.number().int().min(0).max(CHAIN_TOLERANCE_MAX_MS).nullable().optional(),
  chainBackupTolerance: z.number().int().min(0).max(CHAIN_TOLERANCE_MAX_MS).nullable().optional(),
  // 23.8: seconds a primary link must be healthy in a row before the agent
  // returns a group with a backup to it (180). Part of the chain block, so a
  // change restarts the chain of a node that has such a group.
  linkReturnAfter: z.number().int().min(1).max(LINK_RETURN_AFTER_MAX).nullable().optional(),
  // 24.3: what the agent counts for the return: healthy probes in a row (3) and
  // the cap of the back-off between returns, in probe intervals (4); and the
  // seconds it waits for a changed chain before the rollback (not sent = the
  // agent's own, 15). null = unset. The agent decides what each number means.
  linkReturnProbes: z.number().int().min(1).max(LINK_RETURN_PROBES_MAX).nullable().optional(),
  linkReturnBackoffMax: z.number().int().min(1).max(LINK_RETURN_BACKOFF_MAX_MAX).nullable().optional(),
  chainRollbackSec: z.number().int().min(CHAIN_ROLLBACK_SEC_MIN).max(CHAIN_ROLLBACK_SEC_MAX).nullable().optional(),
  // 23.5: not a setting: the consent to the chain restart the three above cause
  // (409 CHAIN_RESTART_REQUIRED), for one request. Never stored, never listed.
  confirmChainRestart: z.boolean().optional(),
  // 23.4: alerts about the links of a cascade's chain (Telegram and the
  // `cascade.link-changed` webhook; on unless false), and when a link counts as
  // down: failed dials in two minutes (100), or failed probes in a row (3).
  // null = the default. The state of the links is tracked either way.
  linkAlerts: z.boolean().optional(),
  linkDownDials: z.number().int().min(1).max(LINK_DOWN_DIALS_MAX).nullable().optional(),
  linkDownProbes: z.number().int().min(1).max(LINK_DOWN_PROBES_MAX).nullable().optional(),
  // 24.5: a down link recovers at fewer failed dials than `linkRecoverDials` (null = a quarter of
  // `linkDownDials`) held for `linkRecoverHold` seconds (null = 120).
  linkRecoverDials: z.number().int().min(1).max(LINK_DOWN_DIALS_MAX).nullable().optional(),
  linkRecoverHold: z.number().int().min(0).max(LINK_RECOVER_HOLD_MAX).nullable().optional(),
  subscriptionPublicHost: z
    .string()
    .max(253)
    .regex(
      /^(https?:\/\/)?[a-z0-9.-]+(:\d{1,5})?$/i,
      'Host only, for example nw.example.com. No path, no trailing slash.',
    )
    .nullable()
    .optional(),
});
