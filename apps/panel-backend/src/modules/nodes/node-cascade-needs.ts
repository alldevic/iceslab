import { ENGINE_NAMES, type EngineName } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import { nativeEngineFor } from './node-engines.js';
import { deadCascadeIds } from '../cascades/cascade-exclusive.js';
import {
  entryProtocolsOf,
  entryReachesCascadeOnlyThroughChain,
  isSingboxEntry,
} from '../cascades/cascade.validation.js';

/** One core a node must keep because a cascade runs on it, and which ones. */
export interface CascadeEngineNeed {
  engine: EngineName;
  cascades: { id: string; name: string; enabled: boolean }[];
}

/**
 * Which cores each node must keep for the cascades it stands in, one of the two
 * reasons a core cannot be removed (core-lifecycle.md section 8; the other is
 * `neededBy` on the core row; a node may end with no core, 25.09).
 *
 * By the fact of the code, what a cascade asks of a node:
 *   - singbox: any node of a v4 cascade (positions or directions), because the
 *     chain process that carries the legs is sing-box on every role;
 *   - the entry core, from the position's entryProtocol, on the nodes of
 *     position 0: that core takes the users in and hands them to the chain;
 *   - amneziawg: both ends of a leg that rides an AWG tunnel (cascade_tunnels);
 *   - xray: every hop of a cascade written before the topology tables, whose
 *     legs the node's xray dials itself.
 *
 * Disabled cascades count too, marked `enabled: false`: removing the core
 * breaks the cascade the day it is switched back on, and the screen decides
 * how to say that. One query for any number of nodes; nodes in no cascade are
 * absent from the map.
 */
export async function cascadeNeedsByNode(nodeIds: string[]): Promise<Map<string, CascadeEngineNeed[]>> {
  const out = new Map<string, CascadeEngineNeed[]>();
  if (nodeIds.length === 0) return out;
  const cascades = await prisma.cascade.findMany({
    where: {
      OR: [
        { hops: { some: { nodeId: { in: nodeIds } } } },
        { positions: { some: { nodes: { some: { nodeId: { in: nodeIds } } } } } },
        { directions: { some: { nodes: { some: { nodeId: { in: nodeIds } } } } } },
        { tunnels: { some: { OR: [{ fromNodeId: { in: nodeIds } }, { toNodeId: { in: nodeIds } }] } } },
      ],
    },
    select: {
      id: true,
      name: true,
      enabled: true,
      hops: { select: { nodeId: true } },
      positions: {
        select: { position: true, entryProtocol: true, entryProtocols: true, nodes: { select: { nodeId: true } } },
      },
      directions: { select: { nodes: { select: { nodeId: true } } } },
      tunnels: { select: { fromNodeId: true, toNodeId: true } },
    },
  });

  // node -> engine -> cascade id -> the cascade's reference
  const acc = new Map<string, Map<EngineName, Map<string, { id: string; name: string; enabled: boolean }>>>();
  const wanted = new Set(nodeIds);
  const need = (nodeId: string, engine: EngineName, c: { id: string; name: string; enabled: boolean }) => {
    if (!wanted.has(nodeId)) return;
    const engines = acc.get(nodeId) ?? new Map();
    const list = engines.get(engine) ?? new Map();
    list.set(c.id, { id: c.id, name: c.name, enabled: c.enabled });
    engines.set(engine, list);
    acc.set(nodeId, engines);
  };

  for (const c of cascades) {
    const v4 = c.positions.length > 0 || c.directions.length > 0;
    if (v4) {
      for (const p of c.positions) {
        for (const n of p.nodes) {
          need(n.nodeId, 'singbox', c);
          // A sing-box entry (11.4) needs sing-box, which every position already
          // does; nativeEngineFor would add xray for shadowsocks.
          // 21.1: one core per protocol of the entry's list. Plain WireGuard runs
          // on the amneziawg core; hysteria on sing-box is a binding's choice, and
          // its native core is the one the entry always names.
          if (p.position === 0) {
            const list = entryProtocolsOf(p);
            for (const protocol of list.length > 0 ? list : ['xray']) {
              if (isSingboxEntry(protocol)) continue;
              need(n.nodeId, protocol === 'wireguard' ? 'amneziawg' : nativeEngineFor(protocol), c);
            }
          }
        }
      }
      for (const d of c.directions) for (const n of d.nodes) need(n.nodeId, 'singbox', c);
    } else {
      for (const h of c.hops) need(h.nodeId, 'xray', c);
    }
    for (const t of c.tunnels) {
      need(t.fromNodeId, 'amneziawg', c);
      need(t.toNodeId, 'amneziawg', c);
    }
  }

  for (const [nodeId, engines] of acc) {
    out.set(
      nodeId,
      ENGINE_NAMES.filter((e) => engines.has(e)).map((engine) => ({
        engine,
        cascades: [...engines.get(engine)!.values()].sort((a, b) => a.name.localeCompare(b.name)),
      })),
    );
  }
  return out;
}

/**
 * 21.1: for each node, the entry protocols its node policy acts on THROUGH the
 * chain (`policyViaChain`): the non-xray protocols of the entry list of the
 * enabled, living cascade the node is an entry of. Those cores render no
 * policy of their own; the chain of the entry draws the node's policy for them
 * (chain.config.ts, entryNodePolicy), so the screen counts them as covered.
 * Canonical order; empty for a node that is not an entry, or whose cascade is
 * off or has lost its way out (A-223).
 */
export async function policyViaChainByNode(nodeIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (nodeIds.length === 0) return out;
  const rows = await prisma.cascadePosition.findMany({
    where: {
      position: 0,
      nodes: { some: { nodeId: { in: nodeIds } } },
      cascade: { enabled: true, id: { notIn: [...(await deadCascadeIds())] } },
    },
    select: { entryProtocol: true, entryProtocols: true, nodes: { select: { nodeId: true } } },
  });
  for (const p of rows) {
    const via = entryProtocolsOf(p).filter(entryReachesCascadeOnlyThroughChain);
    if (via.length === 0) continue;
    for (const n of p.nodes) if (nodeIds.includes(n.nodeId)) out.set(n.nodeId, via);
  }
  return out;
}
