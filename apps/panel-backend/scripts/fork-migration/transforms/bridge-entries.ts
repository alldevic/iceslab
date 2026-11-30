import { CHAIN_ENTRY_PROTOCOLS } from '@iceslab/shared';
import type { Client } from '../pgutil.js';
import { one, rows } from '../pgutil.js';
import type { Report } from '../report.js';
import { step, warn } from '../report.js';

/**
 * The old fork's `hardening.bridgeNonXrayInbounds` (bridges A and B of 040410ac:
 * the non-xray inbounds of the entry node went through the cascade's chain) into
 * the entry protocols of 21.1.
 *
 * Runs after egress-policies (the position's RU split is already the entry
 * node's policy) and before hardening-strip (which takes the key out and loses
 * what it said). The old bridge went through ONE direction only (the journal in
 * cascade.service.ts of 040410ac: "several directions: no bridge"), so only
 * a cascade with exactly one direction is converted; any other is left as it is
 * and written to the report, as is every inbound the bridge never carried.
 */

/** What the old bridge A and B carried, by profile protocol. */
const ALWAYS = ['tuic', 'anytls', 'shadowtls', 'amneziawg', 'wireguard'] as const;
/** Carried only when every binding of the protocol is on sing-box (bridge A took
 *  sing-box inbounds, a native hysteria or shadowsocks never went through it). */
const ON_SINGBOX = ['hysteria', 'shadowsocks'] as const;

/** The canonical order of the entry protocols: the shared list, with plain
 *  WireGuard last when the shared list of this build does not have it yet. */
function canonicalOrder(): string[] {
  const order: string[] = [...CHAIN_ENTRY_PROTOCOLS];
  if (!order.includes('wireguard')) order.push('wireguard');
  return order;
}

export interface BridgeBinding {
  nodeId: string;
  protocol: string;
  engine: string | null;
}

export interface BridgeNode {
  id: string;
  name: string;
  /** hardening.bridgeNonXrayInbounds === true */
  flagged: boolean;
}

export interface BridgeCascade {
  id: string;
  name: string;
  enabled: boolean;
  directions: number;
  positionId: string;
  entryProtocol: string | null;
  entryProtocols: string[];
  /** The nodes of position 0. */
  pool: BridgeNode[];
}

export interface NotCarried {
  node: string;
  cascade?: string;
  what: string;
  reason: string;
}

export interface BridgePlan {
  cascade: string;
  positionId: string;
  nodes: string[];
  was: { entryProtocol: string | null; entryProtocols: string[] };
  entryProtocols: string[];
  primary: string;
}

/** Order a list canonically; names outside the canonical list keep the end, in input order. */
export function canonical(list: Iterable<string>): string[] {
  const order = canonicalOrder();
  const uniq = [...new Set(list)];
  const rank = (p: string): number => {
    const i = order.indexOf(p);
    return i < 0 ? order.length : i;
  };
  return uniq.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i).map((x) => x.p);
}

/**
 * The pure part: which cascades turn into which list, and what is left out.
 * `bindings` are the ENABLED bindings of the nodes (all nodes of the pool).
 */
export function planBridgeEntries(
  flaggedElsewhere: BridgeNode[],
  cascades: BridgeCascade[],
  bindings: BridgeBinding[],
): { plans: BridgePlan[]; notCarried: NotCarried[]; partialPools: Array<{ cascade: string; flagged: string[]; notFlagged: string[] }> } {
  const plans: BridgePlan[] = [];
  const notCarried: NotCarried[] = [];
  const partialPools: Array<{ cascade: string; flagged: string[]; notFlagged: string[] }> = [];
  const inEntry = new Set<string>();

  for (const c of cascades) {
    const flagged = c.pool.filter((n) => n.flagged);
    for (const n of c.pool) inEntry.add(n.id);
    if (flagged.length === 0) continue;
    if (!c.enabled) {
      for (const n of flagged) notCarried.push({ node: n.name, cascade: c.name, what: 'the whole bridge', reason: 'the cascade is disabled; its entry protocols are not changed' });
      continue;
    }
    if (c.directions !== 1) {
      for (const n of flagged) {
        notCarried.push({
          node: n.name,
          cascade: c.name,
          what: 'the whole bridge',
          reason: `the cascade has ${c.directions} directions; the old fork's bridge went through a single direction only (and so, here, does the conversion). The cascade is left as it is`,
        });
      }
      continue;
    }

    const flaggedIds = new Set(flagged.map((n) => n.id));
    const poolIds = new Set(c.pool.map((n) => n.id));
    const nameOf = new Map(c.pool.map((n) => [n.id, n.name]));
    const added = new Set<string>();

    for (const proto of ALWAYS) {
      if (bindings.some((b) => flaggedIds.has(b.nodeId) && b.protocol === proto)) added.add(proto);
    }
    for (const proto of ON_SINGBOX) {
      const onFlagged = bindings.filter((b) => flaggedIds.has(b.nodeId) && b.protocol === proto);
      if (onFlagged.length === 0) continue;
      // The whole pool decides: the save of the cascade checks the protocol on every node of position 0 (ENTRY_PROTOCOL_NOT_ON_SINGBOX).
      const all = bindings.filter((b) => poolIds.has(b.nodeId) && b.protocol === proto);
      const off = all.filter((b) => b.engine !== 'singbox');
      if (off.length === 0) added.add(proto);
      else {
        for (const b of off) {
          notCarried.push({
            node: nameOf.get(b.nodeId) ?? b.nodeId,
            cascade: c.name,
            what: `${proto} on ${b.engine ?? 'its native core'}`,
            reason: proto === 'hysteria' ? 'the old bridge took sing-box inbounds only; a native hysteria did not go through it' : 'the old bridge took sing-box inbounds only; a shadowsocks on xray did not go through it',
          });
        }
      }
    }
    for (const b of bindings) {
      if (!flaggedIds.has(b.nodeId)) continue;
      const name = nameOf.get(b.nodeId) ?? b.nodeId;
      if (b.protocol === 'xray' && b.engine === 'singbox') notCarried.push({ node: name, cascade: c.name, what: 'xray on sing-box', reason: 'not an entry protocol of a cascade (xray enters on the xray core)' });
      else if (['mtproto', 'naive', 'mieru'].includes(b.protocol)) notCarried.push({ node: name, cascade: c.name, what: b.protocol, reason: 'the old bridge did not carry it and the chain has no hand-over for it' });
    }

    // An empty list is the old single protocol; no protocol (or one a cascade does not take) is the xray entry.
    const own = c.entryProtocol && canonicalOrder().includes(c.entryProtocol) ? c.entryProtocol : 'xray';
    const base = c.entryProtocols.length > 0 ? c.entryProtocols : [own];
    const entryProtocols = canonical([...base, ...added]);
    plans.push({
      cascade: c.name,
      positionId: c.positionId,
      nodes: flagged.map((n) => n.name),
      was: { entryProtocol: c.entryProtocol, entryProtocols: c.entryProtocols },
      entryProtocols,
      primary: entryProtocols[0]!,
    });
    if (flagged.length < c.pool.length) {
      partialPools.push({ cascade: c.name, flagged: flagged.map((n) => n.name), notFlagged: c.pool.filter((n) => !n.flagged).map((n) => n.name) });
    }
  }

  for (const n of flaggedElsewhere) {
    if (!inEntry.has(n.id)) notCarried.push({ node: n.name, what: 'the whole bridge', reason: 'the node is not in position 0 of any cascade; the old bridge worked on an entry node only' });
  }
  return { plans, notCarried, partialPools };
}

const MISSING_COLUMN =
  'cascade_positions.entry_protocols does not exist: the migration of milestone 21.1 (several entry protocols) is not in this build, so the bridge cannot be converted. Run the move with a build that has it.';

export async function bridgeEntriesStep(c: Client, report: Report): Promise<void> {
  const flaggedNodes = await rows<{ id: string; name: string }>(
    c,
    `SELECT id, name FROM nodes WHERE deleted_at IS NULL AND hardening ->> 'bridgeNonXrayInbounds' = 'true' ORDER BY name`,
  );
  const flaggedIds = new Set(flaggedNodes.map((n) => n.id));
  if (flaggedIds.size === 0) {
    step(report, { step: 'bridge-entries', status: 'skipped', summary: 'no node has bridgeNonXrayInbounds' });
    report.data['bridgeEntries'] = { plans: [], notCarried: [] };
    return;
  }

  const col = await one<{ n: string }>(
    c,
    `SELECT count(*)::text AS n FROM information_schema.columns WHERE table_name = 'cascade_positions' AND column_name = 'entry_protocols'`,
  );
  // Only when there is something to write: an installation without the flag does not need the 21.1 migration to be here.
  if (Number(col?.n) === 0) throw new Error(MISSING_COLUMN);

  const raw = await rows<{
    cascade_id: string;
    cascade: string;
    enabled: boolean;
    directions: string;
    position_id: string;
    entry_protocol: string | null;
    entry_protocols: string[];
    node_id: string;
    node: string;
    flagged: boolean;
  }>(
    c,
    `SELECT c.id AS cascade_id, c.name AS cascade, c.enabled,
            (SELECT count(*)::text FROM cascade_directions d WHERE d.cascade_id = c.id) AS directions,
            p.id AS position_id, p.entry_protocol, p.entry_protocols,
            n.id AS node_id, n.name AS node, (n.hardening ->> 'bridgeNonXrayInbounds' = 'true') AS flagged
       FROM cascades c
       JOIN cascade_positions p ON p.cascade_id = c.id AND p."position" = 0
       JOIN cascade_position_nodes pn ON pn.position_id = p.id
       JOIN nodes n ON n.id = pn.node_id AND n.deleted_at IS NULL
      ORDER BY c.name, n.name`,
  );
  const byCascade = new Map<string, BridgeCascade>();
  for (const r of raw) {
    let x = byCascade.get(r.cascade_id);
    if (!x) {
      x = {
        id: r.cascade_id,
        name: r.cascade,
        enabled: r.enabled,
        directions: Number(r.directions),
        positionId: r.position_id,
        entryProtocol: r.entry_protocol,
        entryProtocols: r.entry_protocols ?? [],
        pool: [],
      };
      byCascade.set(r.cascade_id, x);
    }
    x.pool.push({ id: r.node_id, name: r.node, flagged: r.flagged });
  }
  const bindings = await rows<{ node_id: string; protocol: string; engine: string | null }>(
    c,
    `SELECT b.node_id, p.protocol, p.engine FROM profile_node_bindings b JOIN profiles p ON p.id = b.profile_id WHERE b.enabled`,
  );
  const { plans, notCarried, partialPools } = planBridgeEntries(
    flaggedNodes.map((n) => ({ id: n.id, name: n.name, flagged: true })),
    [...byCascade.values()],
    bindings.map((b) => ({ nodeId: b.node_id, protocol: b.protocol, engine: b.engine })),
  );

  for (const p of plans) {
    await c.query(`UPDATE cascade_positions SET entry_protocols = $1::varchar[], entry_protocol = $2 WHERE id = $3`, [p.entryProtocols, p.primary, p.positionId]);
  }

  if (notCarried.length) {
    warn(
      report,
      'bridge-entries-not-carried',
      `${notCarried.length} inbounds or whole bridges of the old fork's bridgeNonXrayInbounds are not carried to the entry protocols (listed one by one): their users leave the node directly, as they do for any inbound a cascade does not take.`,
      notCarried,
    );
  }
  for (const p of partialPools) {
    warn(
      report,
      'bridge-entries-pool-partial',
      `Cascade "${p.cascade}": the bridge flag stood on ${p.flagged.length} of its entry nodes only. The protocol list of the new fork belongs to the position, so it now applies to every node of the pool, ${p.notFlagged.join(', ')} included: their users of those protocols go through the chain too.`,
      p,
    );
  }
  step(report, {
    step: 'bridge-entries',
    status: 'done',
    summary: `${plans.length} cascades got entry protocols from the bridge flag (${flaggedNodes.length} flagged nodes); ${notCarried.length} items not carried`,
    details: { plans, notCarried, partialPools },
  });
  report.data['bridgeEntries'] = { plans, notCarried };
}
