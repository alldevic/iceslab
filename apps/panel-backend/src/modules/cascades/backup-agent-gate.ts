import { AGENT_FEATURE_CHAIN_FAILOVER_2, type LinkCongestion } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import { DEFAULT_LINK_CONGESTION, parseLinkCred, planBackupLegs, type BackupLegPlan } from './cascade.config.js';

type Topo = {
  positions: { nodeIds: string[]; backupLinks?: unknown }[];
  directions: { tag?: number; nodeIds: string[]; backupLinks?: unknown }[];
};

/**
 * 24.4: a node at either end of a backup leg must report `chain-failover-2`
 * (the return rule of 24.2 and the retune of the failover without a restart).
 *
 * Refused by FACT, and only for a save that ADDS or CHANGES a backup leg: a
 * cascade that already has its backups stays savable on an agent that predates
 * the feature, as does one that removes them. `agent_features` is `[]` both for
 * an agent that reports none and for a node never polled (the column has no way
 * to tell them apart), so an empty list is answered "no data yet".
 */
export class CascadeAgentTooOldError extends Error {
  readonly code = 'CHAIN_AGENT_TOO_OLD';
  constructor(public nodes: { nodeName: string; features: string[]; noData: boolean }[]) {
    super(
      `A backup link needs an agent that reports "${AGENT_FEATURE_CHAIN_FAILOVER_2}" on both of its ends, and these nodes do not: ` +
        nodes
          .map((n) => `node "${n.nodeName}" (${n.noData ? 'no data yet' : `reports ${n.features.join(', ')}`})`)
          .join('; ') +
        `. Upgrade the agent on them (run the installer with --upgrade) and save again.`,
    );
    this.name = 'CascadeAgentTooOldError';
  }
}

const legKey = (l: { from: string; to: string; rank: number; protocol: string; congestion?: LinkCongestion | undefined }) =>
  `${l.from}|${l.to}|${l.rank}|${l.protocol}|${l.protocol === 'tuic' ? (l.congestion ?? DEFAULT_LINK_CONGESTION) : ''}`;

/** The backup legs this topology has that the stored ones do not, by node pair, rank, cell and congestion. */
export async function addedBackupLegs(cascadeId: string | null, topo: Topo, all = false): Promise<BackupLegPlan[]> {
  const wanted = planBackupLegs(
    topo.positions as Parameters<typeof planBackupLegs>[0],
    topo.directions.map((d) => ({ ...d, tag: d.tag ?? 0 })) as Parameters<typeof planBackupLegs>[1],
  );
  if (wanted.length === 0) return [];
  // 25.4: switching a stored cascade ON brings every leg of it to life, not only the ones this save adds.
  if (all) return wanted;
  const stored = cascadeId
    ? await prisma.cascadeBackupLink.findMany({
        where: { cascadeId },
        select: { fromNodeId: true, toNodeId: true, rank: true, protocol: true, config: true },
      })
    : [];
  const have = new Set(
    stored.map((l) =>
      legKey({
        from: l.fromNodeId,
        to: l.toNodeId,
        rank: l.rank,
        protocol: l.protocol,
        congestion: (parseLinkCred(l.config) as { congestion?: LinkCongestion } | null)?.congestion,
      }),
    ),
  );
  return wanted.filter((w) => !have.has(legKey(w)));
}

export async function assertAgentsKnowFailover(cascadeId: string | null, topo: Topo | undefined, all = false): Promise<void> {
  if (!topo) return;
  const added = await addedBackupLegs(cascadeId, topo, all);
  if (added.length === 0) return;
  const ids = [...new Set(added.flatMap((l) => [l.from, l.to]))];
  const nodes = await prisma.node.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, agentFeatures: true } });
  const old = nodes
    .filter((n) => !n.agentFeatures.includes(AGENT_FEATURE_CHAIN_FAILOVER_2))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((n) => ({ nodeName: n.name, features: n.agentFeatures, noData: n.agentFeatures.length === 0 }));
  if (old.length > 0) throw new CascadeAgentTooOldError(old);
}
