import { createHash } from 'node:crypto';
import { AGENT_FEATURE_CHAIN_FAILOVER_2, AGENT_FEATURE_CHAIN_ROLLBACK, AGENT_FEATURE_CHAIN_ROLLBACK_2 } from '@iceslab/shared';
import { prisma, onTransactionClient } from '../../prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { chainProbeSettings } from './chain-probe-settings.js';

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

/**
 * 25.3: how long a chain that does not come up is held before the agent gives it up (`chain-rollback-2`
 * agents: 45 s; the setting `chainRollbackSec` moves it). Said in the 409, since this is how long the
 * connections stay down when the new config is bad.
 */
export const CHAIN_ROLLBACK_WINDOW_DEFAULT_SECONDS = 45;

/**
 * `restart`: the chain is stopped and started again with the new block (a few seconds of dropped
 * connections; a block that does not come up is given up after the rollback window).
 * `stop`: the save withdraws the chain from the node, and it stays stopped.
 * `none`: 28.2, only a retry of a refused block says it: the block the node would be sent is the one it runs, so
 * the push restarts nothing and the agent only takes the refusal off. A save's forecast never gives it.
 */
export type ChainRestartAction = 'restart' | 'stop' | 'none';

export interface ChainRestartNode {
  id: string;
  name: string;
  /** 25.3: absent only in what a caller built by hand. */
  action?: ChainRestartAction;
  /** 25.3: the node belongs to another cascade that this save moves (it shares a node with this one). */
  moved?: true;
  /**
   * 26.3: the node's agent puts the previous config back when the new one does not come up (it reports
   * `chain-rollback`). `false`: it does not (an agent from before 24.1), and a bad config stays until it is
   * fixed. Absent: what a caller built by hand says nothing about.
   */
  rollback?: boolean;
}

/** 26.3: does an agent with these features put the previous chain block back? */
export function agentRollsBack(features: readonly string[]): boolean {
  return features.includes(AGENT_FEATURE_CHAIN_ROLLBACK) || features.includes(AGENT_FEATURE_CHAIN_ROLLBACK_2);
}

/** 409: the save would restart the chain on these nodes; repeat it with `confirmChainRestart: true`. */
export class ChainRestartRequiredError extends Error {
  readonly code = 'CHAIN_RESTART_REQUIRED';
  readonly estimatedDropSeconds = CHAIN_RESTART_DROP_SECONDS;
  constructor(
    public readonly nodes: ChainRestartNode[],
    public readonly rollbackWindowSeconds: number = CHAIN_ROLLBACK_WINDOW_DEFAULT_SECONDS,
    /** 27.2: what asks (a retry of a refused block is not a save). */
    wording: { subject: string; repeat: string } = { subject: 'Saving', repeat: 'Repeat the save' },
  ) {
    const names = (action: ChainRestartAction, rollback?: boolean) =>
      nodes
        .filter((n) => (n.action ?? 'restart') === action && (rollback === undefined || (n.rollback !== false) === rollback))
        .map((n) => n.name)
        .join(', ');
    // 26.3: what happens to a config that does not come up depends on the node's agent.
    const restartBack = names('restart', true);
    const restartStay = names('restart', false);
    const stop = names('stop');
    const none = names('none');
    super(
      [
        restartBack
          ? `${wording.subject} restarts the chain on ${restartBack}: connections through it drop for about ${CHAIN_RESTART_DROP_SECONDS} seconds, ` +
            `and if the new config does not come up the agent puts the previous one back within ${rollbackWindowSeconds} seconds.`
          : '',
        restartStay
          ? `${wording.subject} restarts the chain on ${restartStay}: connections through it drop for about ${CHAIN_RESTART_DROP_SECONDS} seconds. ` +
            `These agents have no rollback: if the new config does not come up it stays, and the connections stay down until it is fixed.`
          : '',
        stop ? `${wording.subject} stops the chain on ${stop} for good: connections through it end and nothing restarts them.` : '',
        none ? `${wording.subject} does not restart the chain on ${none}: it already runs this config, the agent only takes the refusal off.` : '',
        `${wording.repeat} with confirmChainRestart: true to go on.`,
      ]
        .filter(Boolean)
        .join(' '),
    );
    this.name = 'ChainRestartRequiredError';
  }

  /** The body of the 409, shared by every route that sends it. Old fields kept, new ones added. */
  toBody(): {
    error: string;
    message: string;
    nodes: ChainRestartNode[];
    estimatedDropSeconds: number;
    rollbackWindowSeconds: number;
  } {
    return {
      error: this.code,
      message: this.message,
      nodes: this.nodes,
      estimatedDropSeconds: this.estimatedDropSeconds,
      rollbackWindowSeconds: this.rollbackWindowSeconds,
    };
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
 * chain counts: it stops). `restart`: the agent restarts or stops the chain for
 * it; the rest only receive a block they apply in place. `own`: the nodes the
 * save names; a changed node outside it belongs to another cascade the save moves.
 */
async function nodesChanged(
  render: ChainRender,
  baseline: ChainBaseline,
  own?: ReadonlySet<string>,
): Promise<ChainForecast> {
  const changed: string[] = [];
  const restart = new Map<string, ChainRestartAction>();
  // One after another: this runs on a transaction's connection, where a parallel read is a queue at best.
  for (const [id, before] of baseline) {
    if (before === null) continue;
    const drawn = await render(id);
    if (chainHashOf(drawn) === before.full) continue;
    changed.push(id);
    if (!before.aware || chainRestartHashOf(drawn) !== before.restart) restart.set(id, drawn ? 'restart' : 'stop');
  }
  if (changed.length === 0) return { restart: [], changed: [], rollbackWindowSeconds: CHAIN_ROLLBACK_WINDOW_DEFAULT_SECONDS };
  const rows = await prisma.node.findMany({ where: { id: { in: changed } }, select: { id: true, name: true, agentFeatures: true }, orderBy: { name: 'asc' } });
  const windowSec = (await chainProbeSettings())?.rollbackSec ?? CHAIN_ROLLBACK_WINDOW_DEFAULT_SECONDS;
  return {
    restart: rows
      .filter((r) => restart.has(r.id))
      .map((r) => ({
        id: r.id,
        name: r.name,
        action: restart.get(r.id)!,
        rollback: agentRollsBack(r.agentFeatures),
        ...(own && !own.has(r.id) ? { moved: true as const } : {}),
      })),
    changed: rows.map((r) => ({ id: r.id, name: r.name })),
    rollbackWindowSeconds: windowSec,
  };
}

export interface ChainForecast {
  /** Their chain restarts or stops: what the 409 names. */
  restart: ChainRestartNode[];
  /** Their block changes (a superset of `restart`): what a save sends at once. */
  changed: ChainRestartNode[];
  /** 25.3: the window in which a chain that does not come up is given up. */
  rollbackWindowSeconds: number;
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
  own?: ReadonlySet<string>,
): Promise<void> {
  const { restart, rollbackWindowSeconds } = await dryRun(tx, () => nodesChanged(render, baseline, own));
  if (restart.length > 0) throw new ChainRestartRequiredError(restart, rollbackWindowSeconds);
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
  return { restart: [], changed: [], rollbackWindowSeconds: CHAIN_ROLLBACK_WINDOW_DEFAULT_SECONDS };
}

async function dryRun<T>(tx: Prisma.TransactionClient, fn: () => Promise<T>): Promise<T> {
  // 25.3: the ownership cache (deadCascadeIds) is not touched here: inside the scope it reads the
  // uncommitted rows uncached and stores nothing, so nothing of this run is left for the next request.
  return onTransactionClient(tx, fn);
}
