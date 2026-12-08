import { createHash } from 'node:crypto';
import { prisma, onTransactionClient } from '../../prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { invalidateDeadCascadeCache } from './cascade-exclusive.js';

/**
 * 23.5: does a save restart a node's chain?
 *
 * The agent keeps a running chain when the block it is sent is the one in force
 * (`unchanged()` in apps/node/internal/chain/chain.go: the block re-marshalled
 * with its engine config compacted, byte for byte); any other block restarts
 * sing-box and drops every connection through it. The fingerprint of "the block
 * in force" is therefore sha256 of the block's compact JSON, taken where the
 * block is sent (`nodes.chain_sent_hash`, stamped by the push). `JSON.stringify`
 * is that compact form and keeps the key order the panel sends, which is the
 * order the agent compares the config in.
 */
export function chainHashOf(chain: unknown): string | null {
  return chain ? createHash('sha256').update(JSON.stringify(chain)).digest('hex') : null;
}

/** What a chain restart costs, said to the operator: a few seconds of dropped connections. */
export const CHAIN_RESTART_DROP_SECONDS = 5;

export interface ChainRestartNode {
  id: string;
  name: string;
}

/** 409: the save would restart the chain on these nodes; repeat it with `confirmChainRestart: true`. */
export class ChainRestartRequiredError extends Error {
  readonly code = 'CHAIN_RESTART_REQUIRED';
  readonly estimatedDropSeconds = CHAIN_RESTART_DROP_SECONDS;
  constructor(public readonly nodes: ChainRestartNode[]) {
    super(
      `Saving restarts the chain on ${nodes.map((n) => n.name).join(', ')}: connections through it drop for about ` +
        `${CHAIN_RESTART_DROP_SECONDS} seconds. Repeat the save with confirmChainRestart: true to go on.`,
    );
    this.name = 'ChainRestartRequiredError';
  }
}

export type ChainRender = (nodeId: string) => Promise<unknown>;

/**
 * The block each node holds now, as a fingerprint, read BEFORE the save writes:
 * the stored one, or, for a node that has not been pushed a chain since the
 * column exists, a render of the current state. A node with no block at all is
 * null: nothing runs there, so a chain that starts is not a restart.
 */
export async function chainBaseline(render: ChainRender, nodeIds: string[]): Promise<Map<string, string | null>> {
  const rows = await prisma.node.findMany({
    where: { id: { in: [...new Set(nodeIds)] } },
    select: { id: true, chainSentHash: true },
  });
  const out = new Map<string, string | null>();
  for (const r of rows) out.set(r.id, r.chainSentHash ?? chainHashOf(await render(r.id)));
  return out;
}

/** The nodes whose block, drawn now, differs from the baseline (a withdrawn chain counts: it stops). */
async function nodesChanged(render: ChainRender, baseline: Map<string, string | null>): Promise<ChainRestartNode[]> {
  const changed: string[] = [];
  for (const [id, before] of baseline) {
    if (before === null) continue;
    if (chainHashOf(await render(id)) !== before) changed.push(id);
  }
  if (changed.length === 0) return [];
  return prisma.node.findMany({ where: { id: { in: changed } }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
}

class DryRunRollback extends Error {
  constructor(public readonly nodes: ChainRestartNode[]) {
    super('dry run');
  }
}

/**
 * The check, run on the state a transaction has written and never committed:
 * the chain renderer reads through `prisma`, which `onTransactionClient` points
 * at `tx` for the length of the call, so what is compared is what the REAL save
 * would produce, the writer's own rules included (cells, ports, kept creds),
 * and no second copy of them exists to drift. Throws ChainRestartRequiredError,
 * which rolls the save's transaction back; nothing is pushed from here.
 */
export async function assertChainUnchanged(
  tx: Prisma.TransactionClient,
  render: ChainRender,
  baseline: Map<string, string | null>,
): Promise<void> {
  const nodes = await dryRun(tx, () => nodesChanged(render, baseline));
  if (nodes.length > 0) throw new ChainRestartRequiredError(nodes);
}

/** Same, for a change that is only a write the caller hands over (the settings save): always rolled back. */
export async function chainRestartNodesOf(
  render: ChainRender,
  baseline: Map<string, string | null>,
  write: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<ChainRestartNode[]> {
  try {
    await prisma.$transaction(
      async (tx) => {
        await write(tx);
        throw new DryRunRollback(await dryRun(tx, () => nodesChanged(render, baseline)));
      },
      { timeout: 30_000 },
    );
  } catch (err) {
    if (err instanceof DryRunRollback) return err.nodes;
    throw err;
  }
  return [];
}

async function dryRun<T>(tx: Prisma.TransactionClient, fn: () => Promise<T>): Promise<T> {
  // The ownership cache is a minute long and would hand the dry run the state
  // from before it, then hand the state of the dry run to everyone after it.
  invalidateDeadCascadeCache();
  try {
    return await onTransactionClient(tx, fn);
  } finally {
    invalidateDeadCascadeCache();
  }
}
