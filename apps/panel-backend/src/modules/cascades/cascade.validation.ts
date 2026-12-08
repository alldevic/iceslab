import { countCascadeLinks, MAX_CASCADE_LINKS } from '@iceslab/shared';
import {
  MAX_CASCADE_HOPS,
  MAX_CASCADE_PATH,
  MAX_CASCADE_POSITIONS,
} from './cascade.schemas.js';
import type { CascadeHopInput, CascadePositionInput } from './cascade.schemas.js';
// The RESOLVED shape and not the payload's: these rules run after the merge
// that fills in what a client did not mention, so a direction here always has
// a pool and always has the cell it will actually be saved with. Validating the
// payload instead is how a check and a write come to disagree.
import type { ResolvedDirection } from './direction-merge.js';
import { linkCellFor } from './cascade.config.js';
import { CHAIN_ENTRY_PROTOCOLS, LINK_CELLS, LINK_CELL_ENGINES, SINGBOX_ENTRY_PROTOCOLS } from '@iceslab/shared';

/**
 * A link protocol nothing can carry is refused here, at the save.
 *
 * It used to be accepted and quietly turned into a vless link: the operator
 * chose hysteria, the node built vless, the panel showed hysteria, and the
 * cascade worked, which is what made it invisible. The list of what IS carried
 * lives in cascade.config.ts; the message names the value so the operator reads
 * their own choice back rather than a rule number.
 */
function assertLinkCellExists(protocol: string | null | undefined, where: string): void {
  if (linkCellFor(protocol)) return;
  throw new CascadeValidationError(
    `${where}: ${JSON.stringify(protocol)} is not an inter-hop link cell this build can ` +
      // Read from the list rather than spelled out: it said "vless and
      // shadowsocks" for exactly as long as there were two, and phase 5 made
      // that message name half of what the schema accepts.
      `carry. Available: ${LINK_CELLS.join(', ')} (vless is also stored as "xray"). A hop link ` +
      `is not the same thing as the protocol the entry serves users with.`,
  );
}

/**
 * The protocol the entry serves USERS with, against what the chain can carry.
 *
 * Until now the value was stored and shown and nothing else: the render never
 * read it. So a cascade saved with a hysteria2 or AmneziaWG entry looked
 * finished on the screen and did one of two things, both silent. If that node
 * also had an xray inbound, the chain was drawn there and the operator's hy2
 * users went out of the entry node directly, past every exit and every
 * protection, while the panel showed them a cascade. If it had none, the
 * fragments were dropped with one INFO line in the panel's log and the cascade
 * did nothing at all.
 *
 * Refused at SAVE rather than at render, because at render there is nobody to
 * tell: the operator is long gone and the only trace is a log line. The list is
 * shared with the frontend (CHAIN_ENTRY_PROTOCOLS) so the screen offers exactly
 * what this accepts instead of keeping a second copy that drifts.
 */
/**
 * Entries whose users reach the cascade ONLY through the chain process on the
 * entry node: a hysteria user is a password and an AmneziaWG user a key, so
 * neither can carry a choice of way out, and neither core has an xray drawing
 * to fall back on. The same holds for the four sing-box entries (11.4: tuic,
 * anytls, shadowtls, shadowsocks): their users are passwords too. For these the chain on the entry nodes is not an
 * optimisation but the whole hand-off, which is what the save gate asks about.
 *
 * About the protocol's nature, not about what is allowed: what may be saved is
 * CHAIN_ENTRY_PROTOCOLS (both since t07-wire).
 */
export const ENTRIES_ONLY_THROUGH_CHAIN: readonly string[] = [
  'hysteria',
  'amneziawg',
  // 21.1: a WireGuard user is a key, like an AmneziaWG one.
  'wireguard',
  ...SINGBOX_ENTRY_PROTOCOLS,
];

export function entryReachesCascadeOnlyThroughChain(protocol: string | null | undefined): boolean {
  return protocol != null && ENTRIES_ONLY_THROUGH_CHAIN.includes(protocol);
}

/**
 * 21.1: the entry protocols of a position or hop row, in the canonical order.
 * The list column is the main record; a row written before it reads as the one
 * protocol `entry_protocol` names. And so does a row whose primary was moved
 * alone, by a writer that does not know the list (the 20.4 rollback, a script):
 * a list that does not start with the stored primary is stale, and the primary
 * wins, which is also what "after a rollback only the primary is left" means.
 */
export function entryProtocolsOf(p: {
  entryProtocols?: readonly string[] | null;
  entryProtocol?: string | null;
}): string[] {
  const list = canonicalEntryOrder(p.entryProtocols ?? []);
  if (list.length === 0) return p.entryProtocol ? [p.entryProtocol] : [];
  if (p.entryProtocol && list[0] !== p.entryProtocol) return [p.entryProtocol];
  return list;
}

/** CHAIN_ENTRY_PROTOCOLS order (xray first); a name outside it keeps its place at the end. */
export function canonicalEntryOrder(list: readonly string[]): string[] {
  const rank = (x: string): number => {
    const i = (CHAIN_ENTRY_PROTOCOLS as readonly string[]).indexOf(x);
    return i < 0 ? CHAIN_ENTRY_PROTOCOLS.length : i;
  };
  return [...new Set(list)].map((x, i) => ({ x, i })).sort((a, b) => rank(a.x) - rank(b.x) || a.i - b.i).map((e) => e.x);
}

export function entryHas(list: readonly string[], protocol: string): boolean {
  return list.includes(protocol);
}

export function entryHasXray(list: readonly string[]): boolean {
  return list.includes('xray');
}

/** Some protocol of the list reaches the cascade only through the chain, so the
 *  entry node's chain process takes users from at least one other core. */
export function entryHandsOverCores(list: readonly string[]): boolean {
  return list.some((x) => entryReachesCascadeOnlyThroughChain(x));
}

/** More than one hand-off: the contract carries `userCores` and the agent must know it. */
export function entryHandoffCount(list: readonly string[]): number {
  return list.filter((x) => entryReachesCascadeOnlyThroughChain(x)).length;
}

/** A sing-box entry (11.4): the hand-off names the instance by this protocol. */
export function isSingboxEntry(protocol: string | null | undefined): protocol is (typeof SINGBOX_ENTRY_PROTOCOLS)[number] {
  return protocol != null && (SINGBOX_ENTRY_PROTOCOLS as readonly string[]).includes(protocol);
}

function assertEntryIsChainable(protocol: string): void {
  if ((CHAIN_ENTRY_PROTOCOLS as readonly string[]).includes(protocol)) return;
  throw new CascadeEntryNotChainableError(protocol);
}

/**
 * A distinct error, because this refusal has a CODE the screen matches on.
 *
 * The sentence names no phase any more. It said "phase 7 (amneziawg)" while
 * mtproto, naive and mieru got the same promise by accident: nothing is planned
 * to carry them, and a message that tells an operator to wait for a phase that
 * will not bring their protocol is a wrong answer said politely. What it says
 * now is true for every protocol it can be given: what the chain takes TODAY,
 * read from the one list, so it moves on the day amneziawg joins that list.
 */
export class CascadeEntryNotChainableError extends Error {
  readonly code = 'ENTRY_NOT_CHAINABLE';
  constructor(public protocol: string) {
    super(
      `entry protocol ${protocol} cannot hand its users to the chain; ` +
        `an entry serves one of: ${CHAIN_ENTRY_PROTOCOLS.join(', ')}`,
    );
    this.name = 'CascadeEntryNotChainableError';
  }
}

export class CascadeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CascadeValidationError';
  }
}

/**
 * `entryProtocol` and `entryProtocols` that name different things: 400
 * ENTRY_PROTOCOLS_CONFLICT. The singular is the PRIMARY (first in the canonical
 * order) of the list, so a client that echoes back what it read agrees.
 */
export class CascadeEntryProtocolsConflictError extends CascadeValidationError {
  readonly code = 'ENTRY_PROTOCOLS_CONFLICT';
  constructor(
    public entryProtocol: string,
    public entryProtocols: string[],
  ) {
    super(
      `entryProtocol ${entryProtocol} and entryProtocols [${entryProtocols.join(', ')}] do not agree: ` +
        `send one of them, or make entryProtocol the first of the list`,
    );
    this.name = 'CascadeEntryProtocolsConflictError';
  }
}

/**
 * What a save says about the entry, as one pair: the list in the canonical
 * order and its primary. Either field alone is enough; both must agree.
 * A payload with neither is returned as it is (the topology check names it).
 */
export function normalizeEntryProtocols<T extends { entryProtocol?: string | undefined; entryProtocols?: string[] | undefined }>(
  p: T,
): T {
  if (!p.entryProtocols && !p.entryProtocol) return p;
  const list = canonicalEntryOrder(p.entryProtocols ?? [p.entryProtocol!]);
  if (p.entryProtocols && p.entryProtocol && p.entryProtocol !== list[0]) {
    throw new CascadeEntryProtocolsConflictError(p.entryProtocol, p.entryProtocols);
  }
  return { ...p, entryProtocols: list, entryProtocol: list[0] };
}

/**
 * A direction that is not exactly one of a pool and an outbound, phase 10.
 *
 * With a CODE, because the screen points at the direction: `directionIndex` is
 * its place in the payload, `directionTag` its tag when it already exists
 * (null for a new one, which has none yet).
 */
export class CascadeDirectionShapeError extends CascadeValidationError {
  constructor(
    readonly code: 'DIRECTION_OUTBOUND_AND_NODES' | 'DIRECTION_EMPTY',
    public directionIndex: number,
    public directionTag: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'CascadeDirectionShapeError';
  }
}

/**
 * Every direction is either a pool of our nodes or one named outbound, never
 * both and never neither (ARCH 26.09).
 *
 * Neither used to be allowed, "the tag exists, the machine does not yet". It is
 * refused now: with outbounds in the model an empty direction is ambiguous about
 * which of the two is missing, and serving skipped it silently anyway.
 *
 * And one cascade does not stand two directions on one outbound: the two would
 * be one way out under two tags, and the direction merge matches an outbound
 * direction by it.
 */
export function assertDirectionShapes(directions: ResolvedDirection[]): void {
  const seen = new Set<string>();
  directions.forEach((d, i) => {
    const tag = d.tag ?? null;
    const name = d.countryCode ? `${d.countryCode} (#${i + 1})` : `#${i + 1}`;
    if (d.outboundId && d.nodeIds.length > 0) {
      throw new CascadeDirectionShapeError(
        'DIRECTION_OUTBOUND_AND_NODES',
        i,
        tag,
        `direction ${name} has both nodes and a named outbound. A direction goes out through one ` +
          `of the two: send outboundId: null to keep the nodes, or nodeIds: [] to keep the outbound.`,
      );
    }
    if (!d.outboundId && d.nodeIds.length === 0) {
      throw new CascadeDirectionShapeError(
        'DIRECTION_EMPTY',
        i,
        tag,
        `direction ${name} has neither nodes nor a named outbound, so it has no way out. Give it ` +
          `one of the two, or remove it.`,
      );
    }
    if (d.outboundId) {
      if (seen.has(d.outboundId)) {
        throw new CascadeValidationError(
          `direction ${name} stands on a named outbound another direction of this cascade already ` +
            `goes out through. One outbound is one way out: remove one of the two.`,
        );
      }
      seen.add(d.outboundId);
    }
  });
}

export interface ValidatedTopology {
  positions: CascadePositionInput[];
  directions: ResolvedDirection[];
  /** Number of node-to-node links this topology implies. */
  linkCount: number;
}

/**
 * Validate and normalise a cascade's topology for the v4 storage model. Pure
 * (no DB) so the rules stay unit-testable.
 *
 * v4 collapses the chain/balancer split: there is no `mode`, the shape falls
 * out of the contents, and one set of rules holds for all of them.
 *   - one entry (position 0) plus optional transits, contiguous 0..N-1;
 *   - `entryProtocol` only on the entry, and required there;
 *   - EVERY position carries a `linkProtocol`, because none of them is
 *     terminal: each leads either to the next position or to the directions.
 *     This is the rule that used to differ per mode and made `position` mean
 *     two things at once (last-is-exit for chains, any-non-zero-is-exit for
 *     balancers), which is what silently renumbered tags on delete;
 *   - at least one direction, since a cascade with no way out serves nobody;
 *   - a node appears at most once across positions AND directions together: the
 *     same machine as both a transit and an exit would route traffic into
 *     itself;
 *   - the path (positions plus the direction step) fits MAX_CASCADE_PATH;
 *   - the implied link count fits MAX_CASCADE_LINKS;
 *   - each direction is a pool or a named outbound, exactly one of the two
 *     (phase 10, assertDirectionShapes).
 */
export function validateCascadeTopology(
  positions: CascadePositionInput[],
  directions: ResolvedDirection[],
): ValidatedTopology {
  if (positions.length < 1) {
    throw new CascadeValidationError('a cascade needs an entry position');
  }
  if (positions.length > MAX_CASCADE_POSITIONS) {
    throw new CascadeValidationError(
      `a cascade can have at most ${MAX_CASCADE_POSITIONS} positions (got ${positions.length})`,
    );
  }
  if (directions.length < 1) {
    throw new CascadeValidationError(
      'a cascade needs at least one direction: without one, a client has nowhere to exit',
    );
  }
  if (positions.length + 1 > MAX_CASCADE_PATH) {
    throw new CascadeValidationError(
      `the path is capped at ${MAX_CASCADE_PATH} steps including the direction`,
    );
  }

  const sorted = [...positions].sort((a, b) => a.position - b.position);
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i]!.position !== i) {
      throw new CascadeValidationError(
        `positions must be contiguous 0..${sorted.length - 1} (got ${sorted
          .map((p) => p.position)
          .join(',')})`,
      );
    }
  }

  sorted.forEach((p, i) => {
    const isEntry = i === 0;
    const protocols = entryProtocolsOf(p);
    if (isEntry && protocols.length === 0) {
      throw new CascadeValidationError('the entry position needs an entryProtocol');
    }
    if (isEntry) for (const x of protocols) assertEntryIsChainable(x);
    if (!isEntry && protocols.length > 0) {
      throw new CascadeValidationError(
        `entryProtocol is only valid on the entry, not position ${p.position}`,
      );
    }
    if (!p.linkProtocol) {
      throw new CascadeValidationError(
        `position ${p.position} needs a linkProtocol (it links to ${
          i === sorted.length - 1 ? 'the directions' : 'the next position'
        })`,
      );
    }
    assertLinkCellExists(p.linkProtocol, `position ${p.position}`);
    if (p.nodeIds.length === 0) {
      throw new CascadeValidationError(`position ${p.position} needs at least one node`);
    }
    if (new Set(p.nodeIds).size !== p.nodeIds.length) {
      throw new CascadeValidationError(`position ${p.position} lists the same node twice`);
    }
  });

  /**
   * A-102: a transit tells the directions apart by the credential each leg
   * arrives on, and only the vless cell carries one per direction (a user per
   * direction, routed by `auth_user`). Shadowsocks, hy2 and tuic land every
   * direction on one listener with one secret, so the transit cannot say which
   * way a connection was headed, and every direction left through the first
   * outbound: NL and DE both out of NL, `check` green on both ends. With one
   * direction there is nothing to tell apart and any cell does.
   */
  const blind = blindTransitSteps(sorted, directions.length)[0];
  if (blind) {
    throw new CascadeValidationError(
      `position ${blind.transitPosition} is a transit carrying ${directions.length} directions, and the ` +
        `${blind.cell} ${blind.backup ? 'backup ' : ''}leg into it from position ${blind.fromPosition} cannot tell them apart: every direction ` +
        `would leave through the first. Use vless for that ${blind.backup ? 'backup' : 'step'}, or keep one direction.`,
    );
  }

  assertDirectionShapes(directions);
  for (const d of directions) {
    if (new Set(d.nodeIds).size !== d.nodeIds.length) {
      throw new CascadeValidationError('a direction lists the same node twice');
    }
  }

  /**
   * One node under TWO directions of one cascade, named.
   *
   * The generic "a node cannot appear more than once" below catches this too,
   * and says nothing an operator can act on: with five directions on a screen
   * they are left to find which two. Since phase 5 it is also a harder refusal
   * than it looks, because each direction may choose its own CELL, and the two
   * legs would land on the same node at the same port speaking two protocols.
   * One of them would not bind, and which one is a race.
   */
  const byNode = new Map<string, string[]>();
  directions.forEach((d, i) => {
    const label = d.countryCode ? `${d.countryCode} (#${i + 1})` : `#${i + 1}`;
    for (const nodeId of d.nodeIds) {
      const holders = byNode.get(nodeId) ?? [];
      holders.push(label);
      byNode.set(nodeId, holders);
    }
  });
  for (const [nodeId, holders] of byNode) {
    if (holders.length > 1) {
      throw new CascadeValidationError(
        `node ${nodeId} is behind two directions of this cascade at once (${holders.join(
          ' and ',
        )}). Each direction reaches its nodes over its own leg, and two legs cannot share one ` +
          `node and one port: give the node to one of them, or put a second node behind the other.`,
      );
    }
  }

  const seen = new Set<string>();
  for (const nodeId of [
    ...sorted.flatMap((p) => p.nodeIds),
    ...directions.flatMap((d) => d.nodeIds),
  ]) {
    if (seen.has(nodeId)) {
      throw new CascadeValidationError('a node cannot appear more than once in a cascade');
    }
    seen.add(nodeId);
  }

  const linkCount = countLinks(sorted, directions);
  if (linkCount > MAX_CASCADE_LINKS) {
    throw new CascadeValidationError(
      `this shape needs ${linkCount} links, over the ${MAX_CASCADE_LINKS} cap. Each pair of nodes on adjacent steps is one link with its own listener and secret, so pools multiply.`,
    );
  }

  return { positions: sorted, directions, linkCount };
}

/**
 * A-102: the steps into a transit whose cell cannot tell the directions apart
 * (anything but vless), when there is more than one direction to tell apart.
 * ONE rule for the save, which refuses them, and for the start-up report,
 * which names the ones stored before the refusal (their transit now drops
 * the traffic instead of sending it out of the first direction).
 */
export function blindTransitSteps(
  positions: { position: number; linkProtocol?: string | null; backupLinks?: { linkProtocol: string }[] | null }[],
  directionCount: number,
): { fromPosition: number; transitPosition: number; cell: string; backup?: true }[] {
  if (directionCount <= 1) return [];
  const sorted = [...positions].sort((a, b) => a.position - b.position);
  const out: { fromPosition: number; transitPosition: number; cell: string; backup?: true }[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const cell = linkCellFor(sorted[i]!.linkProtocol);
    if (cell && cell !== 'vless') {
      out.push({ fromPosition: sorted[i]!.position, transitPosition: sorted[i + 1]!.position, cell });
    }
    // 23.3: a backup link has the same blindness, one more listener of it.
    for (const b of sorted[i]!.backupLinks ?? []) {
      const backupCell = linkCellFor(b.linkProtocol);
      if (backupCell && backupCell !== 'vless') {
        out.push({
          fromPosition: sorted[i]!.position,
          transitPosition: sorted[i + 1]!.position,
          cell: backupCell,
          backup: true,
        });
      }
    }
  }
  return out;
}

/**
 * Links implied by a topology: every node on a step pairs with every node on
 * the next. The arithmetic is `countCascadeLinks` in `@iceslab/shared`, which
 * the editor calls too, so the number it shows before saving is this one.
 */
export function countLinks(
  positions: CascadePositionInput[],
  directions: ResolvedDirection[],
): number {
  return countCascadeLinks(positions, directions);
}

/**
 * Fold the redesigned positions/directions payload into the stored hop list.
 *
 * The panel now thinks in positions (a step holding a pool) and directions (a
 * way out with a frozen tag); storage still thinks in single-node hops. Every
 * shape E1 shipped survives the fold:
 *
 *   one entry + one direction   -> chain   (entry, exit)
 *   one entry + N directions    -> balancer (entry, N parallel exits)
 *   entry + transits + one direction -> chain of that length
 *
 * Two shapes do not survive, and both are refused by name rather than mangled:
 * a POOL (several nodes on one step) has nowhere to go, and transits combined
 * with several directions were never representable here at all. Guessing would
 * be worse than refusing: silently dropping the second node of a pool would
 * leave an operator convinced of redundancy they do not have.
 */
export function foldPositionsIntoHops(
  positions: CascadePositionInput[],
  directions: ResolvedDirection[],
): { hops: CascadeHopInput[]; mode: 'chain' | 'balancer' } {
  const sorted = [...positions].sort((a, b) => a.position - b.position);

  for (const p of sorted) {
    if (p.nodeIds.length > 1) {
      throw new CascadeValidationError(
        `position ${p.position} lists ${p.nodeIds.length} nodes. A pool on a position needs the new cascade storage; today a position holds exactly one node.`,
      );
    }
  }
  for (const d of directions) {
    if (d.nodeIds.length > 1) {
      throw new CascadeValidationError(
        `a direction lists ${d.nodeIds.length} nodes. A pool behind a direction needs the new cascade storage; today a direction is one node.`,
      );
    }
    /**
     * ⚠ An EMPTY pool cannot fold either, and this was a 500 until now.
     *
     * v4 says on purpose that a direction may exist with its tag reserved and
     * no machine behind it. The hop model has no way to say that: a hop IS a
     * node. The fold took `nodeIds[0]` with a non-null assertion, so such a
     * direction became a hop whose `nodeId` was `undefined`, the assertion
     * silenced the type checker, and the value travelled to Prisma, which
     * refused an `undefined` inside an `in` array. The operator got "Internal
     * server error" for a shape the panel offers.
     *
     * Refused here like every other unfoldable shape, which means the caller
     * catches it and stores v4 only. Nothing is lost: the legacy rows are a
     * rollback path, and there is nothing to roll back to for a direction the
     * old model could never have held.
     */
    if (d.nodeIds.length === 0) {
      throw new CascadeValidationError(
        'a direction with no node yet cannot be stored as hops: the old model had no way to say "the tag exists, the machine does not".',
      );
    }
  }
  if (directions.length > 1 && sorted.length > 1) {
    throw new CascadeValidationError(
      'transits together with several directions cannot be stored yet: pick either one way out with transits, or several ways out straight from the entry.',
    );
  }
  /**
   * ⚠ A QUIC cell cannot fold either, phase 5, and leaving it able to was a
   * claim on a port nothing would listen on.
   *
   * The hop storage describes legs the node's own xray draws, and xray does not
   * terminate hy2 or tuic: the legacy fragment builder refuses those cells
   * outright. What actually happened without this check is subtler than an
   * error, which is why a test found it rather than an operator. The cascade
   * folded, the hop rows were written with a cred built from the ENTRY's cell
   * (vless, TCP) while the v4 rows carried the direction's tuic leg on UDP, and
   * the node ended up with two claims on 24000 from one cascade. The port check
   * then refused a perfectly legal TCP profile on behalf of a listener that
   * only exists in a table.
   *
   * Read from the engines table rather than from a list of "QUIC cells": the
   * question is whether xray can carry the cell, and that is exactly what
   * LINK_CELL_ENGINES answers.
   */
  const unfoldable = (p: string | null | undefined): boolean => {
    const cell = linkCellFor(p);
    return cell !== null && !LINK_CELL_ENGINES[cell].includes('xray');
  };
  for (const p of sorted) {
    if (unfoldable(p.linkProtocol)) {
      throw new CascadeValidationError(
        `position ${p.position} links onwards over ${p.linkProtocol}, which only the chain process carries. That needs the new cascade storage.`,
      );
    }
  }
  for (const d of directions) {
    if (unfoldable(d.linkProtocol)) {
      throw new CascadeValidationError(
        `a direction is reached over ${d.linkProtocol}, which only the chain process carries. That needs the new cascade storage.`,
      );
    }
  }

  const mode: 'chain' | 'balancer' = directions.length > 1 ? 'balancer' : 'chain';
  const entry = sorted[0]!;
  const hops: CascadeHopInput[] = [
    {
      nodeId: entry.nodeIds[0]!,
      position: 0,
      // The legacy hop holds the primary protocol only (21.1).
      ...(entryProtocolsOf(entry)[0] ? { entryProtocol: entryProtocolsOf(entry)[0] as CascadeHopInput['entryProtocol'] } : {}),
      ...(entry.linkProtocol ? { linkProtocol: entry.linkProtocol } : {}),
    },
  ];

  if (mode === 'balancer') {
    // Exits hang straight off the entry; the entry carries the one uniform
    // link protocol and the exits carry none.
    directions.forEach((d, i) => {
      hops.push({ nodeId: d.nodeIds[0]!, position: i + 1 });
    });
    return { hops, mode };
  }

  // Chain: transits keep their own link protocol, the single direction becomes
  // the terminal hop and carries none.
  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i]!;
    hops.push({
      nodeId: p.nodeIds[0]!,
      position: i,
      ...(p.linkProtocol ? { linkProtocol: p.linkProtocol } : {}),
    });
  }
  hops.push({ nodeId: directions[0]!.nodeIds[0]!, position: sorted.length });
  return { hops, mode };
}

/**
 * Validate + normalise a cascade's hops. Pure (no DB) so the topology rules are
 * unit-testable. Returns the hops sorted by position. Rules common to both modes:
 *   - at least 2 hops (entry + exit(s)), at most MAX_CASCADE_HOPS;
 *   - positions are exactly 0..N-1, unique;
 *   - `entryProtocol` is set ONLY on the entry hop (position 0), and required there;
 *   - a node may not appear twice in one cascade (no loops).
 *
 * `linkProtocol` placement is mode-specific:
 *   - chain:    the sequential entry->...->exit path. Every NON-exit hop carries
 *               the link to the next hop; the single exit omits it (egresses direct).
 *   - balancer: one entry fanning out to N parallel exits. The ENTRY carries the
 *               one (uniform) exit-link protocol; every exit (position >=1) omits
 *               it and egresses direct. Cred generation reads hops[0].linkProtocol
 *               for all exit links, so a per-exit linkProtocol would be silently
 *               ignored: reject it rather than accept a misleading config.
 */
export function validateCascadeHops(
  hops: CascadeHopInput[],
  mode: 'chain' | 'balancer' = 'chain',
): CascadeHopInput[] {
  if (hops.length < 2) {
    throw new CascadeValidationError('a cascade needs at least 2 hops (entry + exit)');
  }
  if (hops.length > MAX_CASCADE_HOPS) {
    throw new CascadeValidationError(
      `a cascade can have at most ${MAX_CASCADE_HOPS} hops (got ${hops.length})`,
    );
  }

  const sorted = [...hops].sort((a, b) => a.position - b.position);

  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i]!.position !== i) {
      throw new CascadeValidationError(
        `hop positions must be contiguous 0..${sorted.length - 1} (got ${sorted.map((h) => h.position).join(',')})`,
      );
    }
  }

  const lastIdx = sorted.length - 1;
  const isBalancer = mode === 'balancer';
  sorted.forEach((h, i) => {
    const isEntry = i === 0;
    // chain: the single last hop is the exit. balancer: every hop past the entry
    // (position >=1) is a parallel exit.
    const isExit = isBalancer ? i >= 1 : i === lastIdx;
    if (isEntry && !h.entryProtocol) {
      throw new CascadeValidationError('the entry hop (position 0) needs an entryProtocol');
    }
    // The legacy shape saves through here, so the gate lives in both or an
    // operator who reaches this path keeps the silent entry.
    if (isEntry && h.entryProtocol) assertEntryIsChainable(h.entryProtocol);
    if (!isEntry && h.entryProtocol) {
      throw new CascadeValidationError(
        `entryProtocol is only valid on the entry hop, not position ${h.position}`,
      );
    }
    // A hop that carries a link to a downstream node needs a linkProtocol; a
    // terminal exit must not. chain: links live on every non-exit hop. balancer:
    // the entry carries the one (uniform) exit-link protocol, exits carry none.
    const carriesLink = isBalancer ? isEntry : !isExit;
    if (carriesLink && !h.linkProtocol) {
      throw new CascadeValidationError(
        isBalancer
          ? 'the entry hop needs a linkProtocol (the uniform protocol for every exit link)'
          : `hop at position ${h.position} needs a linkProtocol (only the exit hop omits it)`,
      );
    }
    if (carriesLink) {
      assertLinkCellExists(h.linkProtocol, `hop at position ${h.position}`);
    }
    if (!carriesLink && h.linkProtocol) {
      throw new CascadeValidationError(
        isBalancer
          ? `balancer exits egress direct and must not have a linkProtocol (position ${h.position})`
          : 'the exit hop egresses direct and must not have a linkProtocol',
      );
    }
  });

  const nodeIds = sorted.map((h) => h.nodeId);
  if (new Set(nodeIds).size !== nodeIds.length) {
    throw new CascadeValidationError('a node cannot appear more than once in a cascade');
  }

  return sorted;
}
