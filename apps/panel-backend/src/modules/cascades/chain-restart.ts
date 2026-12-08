import { createHash } from 'node:crypto';
import { AGENT_FEATURE_CHAIN_FAILOVER_2 } from '@iceslab/shared';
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

/**
 * 24.3: the same fingerprint of the block WITHOUT what an agent with the
 * `chain-failover-2` feature applies in place: `failover` and `rollbackSec`.
 * For such a node a change of those alone restarts nothing, so this is the
 * hash the forecast compares (`nodes.chain_sent_restart_hash`).
 */
export function chainRestartHashOf(chain: unknown): string | null {
  if (!chain || typeof chain !== 'object') return chainHashOf(chain);
  const rest: Record<string, unknown> = { ...(chain as Record<string, unknown>) };
  delete rest.failover;
  delete rest.rollbackSec;
  return chainHashOf(rest);
}

/** Both fingerprints of a block, as a push stamps them on the node. */
export function chainHashesOf(chain: unknown): { chainSentHash: string | null; chainSentRestartHash: string | null } {
  return { chainSentHash: chainHashOf(chain), chainSentRestartHash: chainRestartHashOf(chain) };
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
 * What a node holds, as the forecast reads it. `aware`: the agent reported
 * `chain-failover-2` and the restart fingerprint is known, so only `restart`
 * decides; otherwise `full` does, as before 24.3.
 */
export interface ChainHeld {
  full: string;
  restart: string | null;
  aware: boolean;
}

export type ChainBaseline = Map<string, ChainHeld | null>;

/**
 * The block each node holds now, read BEFORE the save writes: the stored
 * fingerprints, or, for a node that has not been pushed a chain since the
 * columns exist, a render of the current state. A node with no block at all is
 * null: nothing runs there, so a chain that starts is not a restart.
 */
export async function chainBaseline(render: ChainRender, nodeIds: string[]): Promise<ChainBaseline> {
  const rows = await prisma.node.findMany({
    where: { id: { in: [...new Set(nodeIds)] } },
    select: { id: true, chainSentHash: true, chainSentRestartHash: true, agentFeatures: true },
  });
  const out: ChainBaseline = new Map();
  for (const r of rows) {
    let full = r.chainSentHash;
    let restart = r.chainSentRestartHash;
    if (full === null) {
      const drawn = await render(r.id);
      full = chainHashOf(drawn);
      restart = chainRestartHashOf(drawn);
    }
    out.set(
      r.id,
      full === null
        ? null
        : { full, restart, aware: restart !== null && r.agentFeatures.includes(AGENT_FEATURE_CHAIN_FAILOVER_2) },
    );
  }
  return out;
}

/**
 * The nodes whose block, drawn now, differs from the baseline (a withdrawn
 * chain counts: it stops). `restart`: the agent restarts the chain for it; the
 * rest only receive a block they apply in place.
 */
async function nodesChanged(
  render: ChainRender,
  baseline: ChainBaseline,
): Promise<{ restart: ChainRestartNode[]; changed: ChainRestartNode[] }> {
  const changed: string[] = [];
  const restart = new Set<string>();
  for (const [id, before] of baseline) {
    if (before === null) continue;
    const drawn = await render(id);
    if (chainHashOf(drawn) === before.full) continue;
    changed.push(id);
    if (!before.aware || chainRestartHashOf(drawn) !== before.restart) restart.add(id);
  }
  if (changed.length === 0) return { restart: [], changed: [] };
  const rows = await prisma.node.findMany({ where: { id: { in: changed } }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
  return { restart: rows.filter((r) => restart.has(r.id)), changed: rows };
}

export interface ChainForecast {
  /** Their chain restarts: what the 409 names. */
  restart: ChainRestartNode[];
  /** Their block changes (a superset of `restart`): what a save sends at once. */
  changed: ChainRestartNode[];
}

class DryRunRollback extends Error {
  constructor(public readonly nodes: ChainForecast) {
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
  baseline: ChainBaseline,
): Promise<void> {
  const { restart } = await dryRun(tx, () => nodesChanged(render, baseline));
  if (restart.length > 0) throw new ChainRestartRequiredError(restart);
}

/** Same, for a change that is only a write the caller hands over (the settings save): always rolled back. */
export async function chainRestartNodesOf(
  render: ChainRender,
  baseline: ChainBaseline,
  write: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<ChainForecast> {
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
  return { restart: [], changed: [] };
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
