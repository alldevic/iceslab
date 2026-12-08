import type { ChainRollback, StoredChainStatus } from '@iceslab/shared';
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../prisma.js';
import { eventBus } from '../../lib/infra/event-bus.js';

/**
 * 25.3: a chain block the agent gave up. The agent keeps running what it ran before and says so twice:
 * in the answer to the push that carried the block (500 `ADAPTER_FAILED`, `chainRolledBack`) and in
 * /healthz (`chain.rolledBack`, which the poll stores in `nodes.chain_status` as it stores the rest of the
 * block). A rollback is one fact however many times it is read, so the message goes out once per `at`.
 */

/** The enabled cascades a node is a member of, for the message. */
async function cascadesOfNode(nodeId: string): Promise<{ id: string; name: string }[]> {
  return prisma.cascade.findMany({
    where: {
      enabled: true,
      OR: [
        { hops: { some: { nodeId } } },
        { positions: { some: { nodes: { some: { nodeId } } } } },
        { directions: { some: { nodes: { some: { nodeId } } } } },
      ],
    },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });
}

/** Said when `fresh` is a rollback the node row did not hold yet (`storedAt`: the `at` it held, if any). */
export async function announceChainRollback(
  node: { id: string; name: string },
  fresh: ChainRollback | undefined,
  storedAt: string | undefined,
): Promise<boolean> {
  if (!fresh || typeof fresh.at !== 'string' || fresh.at === storedAt) return false;
  eventBus.emit('cascade.chain-rolled-back', {
    nodeId: node.id,
    nodeName: node.name,
    reason: String(fresh.reason ?? ''),
    at: fresh.at,
    cascades: await cascadesOfNode(node.id).catch(() => []),
  });
  return true;
}

/** A rollback in the answer to a push is well-formed or ignored: it is the agent's word, not ours. */
export function rollbackOf(v: unknown): ChainRollback | undefined {
  const r = v as { reason?: unknown; at?: unknown } | null | undefined;
  if (!r || typeof r.at !== 'string' || r.at === '' || typeof r.reason !== 'string') return undefined;
  return { reason: r.reason.slice(0, 2000), at: r.at };
}

/**
 * The push was refused and rolled back: keep the fact on the node at once (the poll would bring it within
 * its period) and say it. Best effort, like the stamp beside it: the job has failed already and failing
 * to record why must not replace the real error.
 */
export async function recordPushedRollback(node: { id: string; name: string }, rollback: ChainRollback): Promise<void> {
  const row = await prisma.node.findUnique({ where: { id: node.id }, select: { chainStatus: true } });
  const stored = (row?.chainStatus as StoredChainStatus | null) ?? null;
  // No block stored yet (no poll since the first chain push): the poll writes the whole of it, rollback included.
  if (stored) {
    await prisma.node.update({
      where: { id: node.id },
      data: { chainStatus: { ...stored, rolledBack: rollback } as unknown as Prisma.InputJsonValue },
    });
  }
  await announceChainRollback(node, rollback, stored?.rolledBack?.at);
}
