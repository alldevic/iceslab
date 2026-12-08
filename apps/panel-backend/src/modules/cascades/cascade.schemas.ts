import { z } from 'zod';
import {
  LINE_LABEL_MAX_LENGTH,
  LINK_CELLS,
  LINK_CONGESTIONS,
  LINK_UNDERLAYS,
  MAX_BACKUP_LINKS,
} from '@iceslab/shared';

// Max hops in a single cascade. Each hop adds latency + an inter-hop link
// (UFW port LINK_PORT_BASE+i), so the chain is capped. Enforced at the schema
// edge (early 400) AND in validateCascadeHops (defensive), and mirrored in the
// frontend cascade builder (the "Add hop" button stops here). Positions are
// 0..MAX_CASCADE_HOPS-1.
// A-175: the one value lives in packages/shared, which the screen reads too.
export { MAX_CASCADE_HOPS } from '@iceslab/shared';
import { MAX_CASCADE_HOPS } from '@iceslab/shared';

// ───── v4 limits ─────
//
// Longest path a client's traffic may take: the entry, any transits, and the
// direction it leaves through. Each step adds latency and one inter-node link,
// so it is capped. The limit covers positions AND the direction, which is why
// the positions-only bound is one lower.
export const MAX_CASCADE_PATH = 5;
/** Positions only: the direction occupies the last step of the path. */
export const MAX_CASCADE_POSITIONS = MAX_CASCADE_PATH - 1;

// A direction tag is the low byte of the uint16 route tag (the high byte is the
// route-policy ordinal), so 255 is a hard ceiling. It is also a LIFETIME
// ceiling per cascade: tags are never reused, so deleting and recreating
// directions consumes the space. Burning through it must produce a clear error,
// not a silently colliding tag.
export const MAX_DIRECTION_TAG = 255;

// Total node-to-node links a cascade may carry. With a pool of M nodes on one
// step and N on the next, that step alone costs M*N listeners, each with its
// own port and secret. The cap is on the sum across every step.
//
// Declared in `@iceslab/shared`, which the cascade editor reads too (with the
// counting function), and re-exported for the importers that take it from here.
export { MAX_CASCADE_LINKS } from '@iceslab/shared';

// The full 7-core protocol set. Stored as free strings on the hop; the
// node-agent realises each entry/link cell native-first (xray entry ->
// vless/ss2022/wg links), bridges later. See docs/plan/ROADMAP.md "C. Каскады".
export const CascadeProtocol = z.enum([
  'xray',
  'hysteria',
  'amneziawg',
  'naive',
  'shadowsocks',
  'mtproto',
  'mieru',
  // 11.4: entries only, served by sing-box (CHAIN_ENTRY_PROTOCOLS).
  'tuic',
  'anytls',
  'shadowtls',
  // 21.1: an entry only (CHAIN_ENTRY_PROTOCOLS), handed over by TPROXY.
  'wireguard',
]);

/**
 * What a LEG may be made of, on the wire.
 *
 * ⚠ A different dictionary from `CascadeProtocol` above, which is what a node
 * serves USERS with. They meet on two words and diverge on the rest: `vless`
 * is a cell and not a protocol at all, `tuic` is both, and `hy2` is the cell
 * whose protocol is spelled `hysteria`. One column used to take either, and
 * phase 5 makes that undecidable, so the schema now takes only cells.
 *
 * `xray` is accepted for ONE release as the old engine name for the vless
 * cell: the panel's screens moved with the migration, somebody's script did
 * not. It is translated and logged in `linkCellFor`.
 */
const LinkCellValue = z.enum([...LINK_CELLS, 'xray']);

/**
 * The knobs of a leg, wherever a leg is chosen.
 *
 * ONE definition for the position and for the direction, because they are one
 * field: same column name, same reader in the service, same three values. Two
 * copies would be the third copy of this dictionary, and the first two already
 * drifted apart once.
 *
 * `.strict()` so a knob this build does not know is a refusal rather than a
 * silent no-op: a control that saves and changes nothing is worse than a 400.
 * Only the tuic congestion controller lives here, and only the three values the
 * ENGINE takes, measured with `sing-box check`: anything else is answered with
 * "unknown congestion control algorithm" on the node, long after the save.
 *
 * No secret is ever accepted here. Every password and salt is minted by the
 * panel and lives in the credential, and so are the keys, the inner addresses
 * and the port of an `awg` underlay's tunnel (CascadeTunnel).
 */
const LinkParamsValue = z
  .object({
    congestion: z.enum(LINK_CONGESTIONS).optional(),
    // Phase 8: what the leg rides on. Absent is `direct`, which is what every
    // leg did before the knob; `awg` raises a tunnel between the two hops and
    // runs the leg inside it (see LINK_UNDERLAYS in shared).
    underlay: z.enum(LINK_UNDERLAYS).optional(),
  })
  .strict()
  .nullish();
/**
 * 23.3: the backup links of a step, up to three, rank = place in the list.
 *
 * A cell and, for tuic, the congestion controller; nothing else is accepted
 * (`.strict()`): the port is 24000 + 10 * rank + step, the keys are minted, and
 * a backup is always over the internet (no underlay). Three states on a position
 * and a direction like the knobs: absent keeps what is stored, `null` on a
 * position is none, `null` on a direction is "the last position's", `[]` on a
 * direction is none.
 */
const BackupLinksValue = z
  .array(
    z
      .object({
        linkProtocol: LinkCellValue,
        linkParams: z.object({ congestion: z.enum(LINK_CONGESTIONS).optional() }).strict().nullish(),
      })
      .strict(),
  )
  .max(MAX_BACKUP_LINKS)
  .nullish();

export const CascadeHopSchema = z.object({
  nodeId: z.uuid(),
  /** 0 = entry, highest = exit. Must be contiguous 0..N-1 across the cascade. */
  position: z.number().int().min(0).max(MAX_CASCADE_HOPS - 1),
  /** Client-facing protocol; only valid on the entry hop. */
  entryProtocol: CascadeProtocol.optional(),
  /** CELL to the NEXT hop; omitted on the exit hop. See LinkCellValue. */
  linkProtocol: LinkCellValue.optional(),
});

/** 'chain' = sequential entry->...->exit (default/legacy). 'balancer' = one
 *  entry that latency-balances across N parallel exits (the "auto" node): hop
 *  position 0 is the entry, every hop position >=1 is a parallel exit. */
export const CascadeMode = z.enum(['chain', 'balancer']);

// ───── v4 shape (what the redesigned screens send) ─────
//
// The panel was rebuilt around positions and directions: a position is a step
// of the path holding a POOL of interchangeable nodes, a direction is a way out
// carrying a frozen tag. The storage model behind this endpoint is still the
// older one, where a cascade is an ordered list of single-node hops.
//
// Rather than block the screens until storage catches up, this accepts the new
// shape and folds it into the old one whenever the topology is expressible
// there. Everything E1 shipped is: one entry plus one exit is a chain, one
// entry plus N exits is a balancer. What does NOT fit is rejected by name, so
// an operator learns the limit instead of watching a button stay dead:
//
//   - more than one node on a position (a pool) needs the new storage;
//   - transits combined with several directions had no representation at all
//     in the old model, which is precisely why the rewrite exists.
export const CascadePositionSchema = z.object({
  nodeIds: z.array(z.uuid()).min(1),
  position: z.number().int().min(0).max(MAX_CASCADE_HOPS - 1),
  /** The primary entry protocol (the first of `entryProtocols` in the canonical
   *  order). Kept for scripts and the 20.4 rollback; see `entryProtocols`. */
  entryProtocol: CascadeProtocol.optional(),
  /**
   * 21.1: every protocol the entry serves, one to eight, no repeats. Either
   * this or `entryProtocol` is enough; both must agree (ENTRY_PROTOCOLS_CONFLICT,
   * decided by the service, which owns the canonical order).
   */
  entryProtocols: z
    .array(CascadeProtocol)
    .min(1)
    .max(8)
    .refine((l) => new Set(l).size === l.length, { message: 'entryProtocols must not repeat a protocol' })
    .optional(),
  linkProtocol: LinkCellValue.optional(),
  /**
   * What the operator chose about THIS position's leg beyond the cell.
   *
   * The same field a direction has, with the same guard and the same reader:
   * only the tuic congestion controller today, and only the three values the
   * engine takes. It was promised to positions when the contract was written
   * and shipped to directions only, so the leg between two steps took the
   * default whatever the screen offered.
   *
   * ⚠ Absent is not null here either, see the rule on the direction schema
   * below: a payload that does not mention the knob is not asking to clear it.
   */
  linkParams: LinkParamsValue,
  /** 23.3: the backup links of the leg out of this position. */
  backupLinks: BackupLinksValue,
});

/**
 * ⚠ THE RULE FOR EVERY FIELD BELOW: an ABSENT key is not a value, it is the
 * absence of an edit.
 *
 * A direction is read with three states and written with two, which is where
 * this goes wrong. `linkProtocol: null` is a value with a meaning of its own
 * ("the entry's cell"), so a server that reads a missing key as null has no way
 * left to say "do not touch this", and every PUT that mentions one direction
 * silently rewrites the others.
 *
 * Measured by FRONT on 2026-09-22 against a live panel: with DE reached over
 * the entry's cell and NL over hy2, a PUT carrying a leg for DE came back as
 * DE tuic / NL null. NL had lost its leg, and its clients would have left the
 * country over a different transport, under people, with nothing in any log.
 *
 * This is the incident of 2026-07-31 in a new place: a squad save sent a list
 * the screen did not edit and wiped `profileIds`, and a subscription went dark.
 * The rule learned there is the rule here, one field narrower: what the client
 * did not mention, the server does not touch. `resolveDirections` in the
 * service is where that is applied, and it is applied BEFORE validation and
 * before the gates, so what is checked is what will be stored.
 */
export const CascadeDirectionSchema = z.object({
  /** Identifies a direction that ALREADY EXISTS, so it keeps its tag across an
   *  edit. Absent = a new direction, which gets the next tag from the cascade's
   *  counter. A stored direction missing from the payload is deleted and its
   *  tag burns with it, never handed to anyone else. */
  id: z.uuid().optional(),
  /** Never accepted from the client: the panel issues tags and never reuses
   *  them, because a tag travels in the user's UUID and squad ACL cuts access
   *  by it. Kept in the schema (and ignored) so a client can round-trip its own
   *  payload without stripping fields. */
  tag: z.number().int().optional(),
  countryCode: z.string().length(2).nullish(),
  /**
   * The name this direction's line carries in the subscriber's client (11.3).
   * Absent leaves the pinned name alone; null or an empty string clears it and
   * the name is derived again (`<flag> <cascade name> → <CC>`); a string pins
   * it. Pinning is how a rename the operator makes for their own reasons stays
   * out of the subscribers' clients: a renamed line is not renamed there, it is
   * a second server beside the old one.
   */
  label: z.string().max(LINE_LABEL_MAX_LENGTH).nullish(),
  /**
   * Empty only beside an `outboundId` (phase 10): a direction with neither a
   * pool nor an outbound is refused, DIRECTION_EMPTY (ARCH 26.09). It used to
   * be allowed as "the tag exists, the node does not yet".
   *
   * ⚠ And it may be ABSENT, which is a different thing: see the rule below.
   * `.default([])` used to stand here, and a default is exactly what destroys
   * the distinction, because zod fills it in before the service can tell that
   * the client said nothing. A payload that did not mention the pool would
   * arrive as an empty one and the direction would stop serving.
   */
  nodeIds: z.array(z.uuid()).optional(),
  /**
   * Phase 10: the named outbound this direction goes out through, IN PLACE of
   * a pool. Exactly one of the two: both is DIRECTION_OUTBOUND_AND_NODES,
   * neither is DIRECTION_EMPTY. Three values like every field here: absent
   * keeps what is stored, null takes the direction off its outbound, an id
   * puts it on one. Switching a direction between the two means sending both
   * keys, the one being left as null or [].
   */
  outboundId: z.uuid().nullish(),
  /**
   * The cell of the LAST leg, the one that reaches this direction (phase 5).
   *
   * `null` means "the entry's cell", which is what every direction did before
   * this existed. Absent and null are the same thing here on purpose: a client
   * that omits the field is not asking for a change.
   */
  linkProtocol: LinkCellValue.nullish(),
  /**
   * What the operator chose about that leg beyond the cell.
   *
   * Only the tuic congestion controller today, and only the three values the
   * ENGINE takes: sing-box answers "unknown congestion control algorithm:
   * brutal" for anything else, so offering a fourth would be a control that
   * refuses the config on the node while the panel reports the leg saved.
   *
   * No secret is ever accepted here. The obfuscation salt and every password
   * are minted by the panel and live in the credential.
   */
  linkParams: LinkParamsValue,
  /** 23.3: the backup links of the last leg; null = the last position's. */
  backupLinks: BackupLinksValue,
  /**
   * ⚠ NEVER READ FROM A REQUEST. The port is derived from the shape of the
   * cascade (LINK_PORT_BASE + the last step) and written by the server, so a
   * client that could set it could point a leg at a port the node already uses
   * for something else. Kept in the schema and IGNORED so a client can
   * round-trip its own payload without stripping fields, exactly as `tag` is.
   */
  linkPort: z.number().int().nullish(),
});

/**
 * 24.6: the camouflage `dest`, `host:port`. The host is a name (LDH labels, dots)
 * or an IPv4 or a bracketed IPv6 (`[::1]:443`); the port is 1..65535. Port 0 used
 * to pass and silently meant 443, and `x:99999` passed and put a dead target in
 * every vless link. The messages are CODES the screen translates (ru/en).
 */
export const LINK_DEST_ERRORS = {
  format: 'LINK_DEST_FORMAT',
  host: 'LINK_DEST_HOST',
  port: 'LINK_DEST_PORT',
  serverName: 'LINK_SERVER_NAME',
} as const;

const DEST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const DEST_IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** The first thing wrong with a `host:port`, as a code, or null. */
export function linkDestProblem(dest: string): string | null {
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]]+):(\d+)$/.exec(dest);
  if (!m) return LINK_DEST_ERRORS.format;
  const host = m[1]!;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return LINK_DEST_ERRORS.port;
  if (host.startsWith('[')) {
    // Bracketed v6: at least two colons, hex groups only.
    const v6 = host.slice(1, -1);
    return /^[0-9a-f:.]+$/.test(v6) && (v6.match(/:/g)?.length ?? 0) >= 2 && !/:::|^:[^:]|[^:]:$/.test(v6)
      ? null
      : LINK_DEST_ERRORS.host;
  }
  if (/^[\d.]+$/.test(host)) return DEST_IPV4.test(host) ? null : LINK_DEST_ERRORS.host;
  return DEST_NAME.test(host) && host.length <= 253 ? null : LINK_DEST_ERRORS.host;
}

/**
 * 23.1: the camouflage target of a cascade's new REALITY legs. Shape only; the
 * panel measures it before saving (409 LINK_CAMOUFLAGE_REFUSED). `dest`
 * defaults to `serverName:443`.
 */
export const LinkCamouflageSchema = z
  .object({
    serverName: z
      .string()
      .trim()
      .toLowerCase()
      .min(3, LINK_DEST_ERRORS.serverName)
      .max(253, LINK_DEST_ERRORS.serverName)
      .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, LINK_DEST_ERRORS.serverName),
    dest: z
      .string()
      .trim()
      .toLowerCase()
      .max(260, LINK_DEST_ERRORS.format)
      .superRefine((v, ctx) => {
        const problem = v === '' ? null : linkDestProblem(v);
        if (problem) ctx.addIssue({ code: 'custom', message: problem });
      })
      .nullish()
      .transform((v) => v || undefined),
  })
  .strict();

const CascadeBaseFields = {
  name: z.string().min(1).max(64),
  enabled: z.boolean().default(true),
  /** When true (default), hide the cascade's non-entry (exit/transit) nodes
   *  from the raw subscription; uncheck to also expose them as direct picks. */
  hideHopsFromSub: z.boolean().default(true),
  /** Offer the Auto line: one profile that names no direction and lets the
   *  entry pick the fastest exit. Off by default, see the schema comment. */
  autoProfile: z.boolean().default(false),
  /** The pinned name of the Auto line, same three values as a direction's
   *  `label`: absent leaves it, null or empty clears it, a string pins it. */
  autoLabel: z.string().max(LINE_LABEL_MAX_LENGTH).nullish(),
  /** Phase 9.3: the route policy for the entry's users who cannot pick one.
   *  Absent = none on create; on update absent = no edit, null = clear. */
  entryPolicyId: z.uuid().nullable().optional(),
  /** 23.1: absent or null = the default target for new legs. */
  linkCamouflage: LinkCamouflageSchema.nullish().transform((v) => v ?? null),
};

export const CreateCascadeSchema = z
  .object({
    ...CascadeBaseFields,
    mode: CascadeMode.default('chain'),
    hops: z.array(CascadeHopSchema).min(2).max(MAX_CASCADE_HOPS).optional(),
    positions: z.array(CascadePositionSchema).min(1).max(MAX_CASCADE_HOPS).optional(),
    directions: z.array(CascadeDirectionSchema).min(1).optional(),
  })
  .superRefine((val, ctx) => {
    const hasV4 = val.positions !== undefined || val.directions !== undefined;
    if (!hasV4 && !val.hops) {
      ctx.addIssue({ code: 'custom', message: 'hops, or positions + directions, is required', path: ['hops'] });
      return;
    }
    if (hasV4 && (val.positions === undefined || val.directions === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'positions and directions must be sent together',
        path: [val.positions === undefined ? 'positions' : 'directions'],
      });
    }
  });

export const UpdateCascadeSchema = z
  .object({
    name: z.string().min(1).max(64).optional(),
    enabled: z.boolean().optional(),
    mode: CascadeMode.optional(),
    hideHopsFromSub: z.boolean().optional(),
    autoProfile: z.boolean().optional(),
    autoLabel: z.string().max(LINE_LABEL_MAX_LENGTH).nullish(),
    // No default: absent is no edit, null clears (the three-value rule).
    entryPolicyId: z.uuid().nullable().optional(),
    // 23.1: absent = no edit, null = back to the default (legs keep theirs).
    linkCamouflage: LinkCamouflageSchema.nullable().optional(),
    hops: z.array(CascadeHopSchema).min(2).max(MAX_CASCADE_HOPS).optional(),
    positions: z.array(CascadePositionSchema).min(1).max(MAX_CASCADE_HOPS).optional(),
    directions: z.array(CascadeDirectionSchema).min(1).optional(),
    /**
     * Consent to an entry-protocol switch that takes profiles out of the
     * cascade (phase 6, 409 ENTRY_CHANGE_DROPS_USERS). Only `true` counts, and
     * it lives for ONE request: nothing stores it, so the next switch asks
     * again. A flag that stuck would let a later edit move people with no
     * question at all.
     */
    confirmEntryChange: z.boolean().optional(),
    /**
     * Consent to a save that restarts the chain on some nodes (23.5, 409
     * CHAIN_RESTART_REQUIRED). One request, nothing stores it, like the one above.
     */
    confirmChainRestart: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if ((val.positions === undefined) !== (val.directions === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'positions and directions must be sent together',
        path: [val.positions === undefined ? 'positions' : 'directions'],
      });
    }
  });

export const CascadeIdParamSchema = z.object({ id: z.uuid() });

/** POST /api/cascades/:id/tunnels/rotate: one node pair, or no body for all.
 *  Both ends or neither: half a pair names no tunnel. */
export const RotateTunnelsSchema = z
  .object({ fromNodeId: z.uuid().optional(), toNodeId: z.uuid().optional() })
  .strict()
  .refine((b) => (b.fromNodeId === undefined) === (b.toNodeId === undefined), {
    message: 'fromNodeId and toNodeId go together',
  });

export type CascadeHopInput = z.infer<typeof CascadeHopSchema>;
export type CascadePositionInput = z.infer<typeof CascadePositionSchema>;
export type CascadeDirectionInput = z.infer<typeof CascadeDirectionSchema>;
export type CreateCascadeInput = z.infer<typeof CreateCascadeSchema>;
export type UpdateCascadeInput = z.infer<typeof UpdateCascadeSchema>;
