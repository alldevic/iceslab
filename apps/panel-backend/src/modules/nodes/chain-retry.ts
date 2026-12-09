import { AGENT_FEATURE_CHAIN_RETRY, type StoredChainStatus } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import {
  agentRollsBack,
  CHAIN_ROLLBACK_WINDOW_DEFAULT_SECONDS,
  chainRestartHashOf,
  ChainRestartRequiredError,
  type ChainRestartAction,
} from '../cascades/chain-restart.js';
import { chainProbeSettings } from '../cascades/chain-probe-settings.js';
import { getLogger } from '../../lib/infra/logger.js';
import { getChainForNode } from '../cascades/cascade.service.js';
import { enqueueNodePush } from '../inbounds/inbounds.queue.js';
import { NodeRequestError, NodeTransport } from './nodes.transport.js';

/**
 * 26.3: "Retry the chain config". The agent keeps a chain block it gave up on (`chain.refused` of /healthz,
 * a row per refusal with its `key`) and does not try it again by itself. `POST /chain/retry {key}` takes
 * one refusal off the list (`"all"`: every one); the panel then pushes at once, so the block is tried
 * now, not at the next change.
 *
 * 27.2: the push restarts this node's chain, and a block that does not come up keeps the connections through it
 * down until the agent gives it up (the rollback window), so without `confirm` the answer is the same 409
 * CHAIN_RESTART_REQUIRED a cascade save gives, naming the node and the window. Only this node's chain restarts;
 * the cascades that pass through it lose their connections for the same time.
 */

export class ChainRetryError extends Error {
  constructor(
    message: string,
    /** NOT_FOUND; UPDATE_AGENT: the agent has no `chain-retry`; NO_SUCH_REFUSAL: the key is not on its list; NODE_FAILED. */
    public readonly code: 'NODE_NOT_FOUND' | 'UPDATE_AGENT' | 'NO_SUCH_REFUSAL' | 'NODE_FAILED',
  ) {
    super(message);
    this.name = 'ChainRetryError';
  }
}

/**
 * 28.2: does the retry push restart the chain? Not when the block the node is sent now (what the panel draws)
 * is the one it was sent last (same restart hash: the agent keeps a running chain for it, and applies what
 * the hash leaves out in place), that chain is running, and the card holds no rollback of that very block
 * (`rolledBackSentHash` is the hash of the block that was refused, so it equal to `chainSentHash` means the
 * sent block did not come up and the retry starts it). Then the sent block is the running one. The answer is
 * a forecast like the save's: the question is asked either way.
 */
async function retryAction(node: {
  id: string;
  chainStatus: unknown;
  chainSentHash: string | null;
  chainSentRestartHash: string | null;
}): Promise<ChainRestartAction> {
  const status = node.chainStatus as StoredChainStatus | null;
  if (status?.running !== true || node.chainSentRestartHash === null) return 'restart';
  if (status.rolledBack && (status.rolledBackSentHash ?? null) === node.chainSentHash) return 'restart';
  const drawn = chainRestartHashOf(await getChainForNode(node.id));
  return drawn !== null && drawn === node.chainSentRestartHash ? 'none' : 'restart';
}

export async function retryNodeChain(nodeId: string, key: string, confirm = false): Promise<{ key: string; pushed: true }> {
  const node = await prisma.node.findFirst({
    where: { id: nodeId, deletedAt: null },
    select: { id: true, name: true, address: true, agentFeatures: true, chainStatus: true, chainSentHash: true, chainSentRestartHash: true },
  });
  if (!node) throw new ChainRetryError(`node ${nodeId} not found`, 'NODE_NOT_FOUND');
  if (!node.agentFeatures.includes(AGENT_FEATURE_CHAIN_RETRY)) {
    throw new ChainRetryError(
      `node ${node.name}: the agent cannot retry a refused chain config (no "${AGENT_FEATURE_CHAIN_RETRY}"), update it or delete /etc/iceslab-node/chain/chain.refused on the node`,
      'UPDATE_AGENT',
    );
  }
  // A key the panel last saw on the node; the agent has the last word, but a typo is not sent on.
  const held = (node.chainStatus as StoredChainStatus | null)?.refused ?? [];
  if (key !== 'all' && !held.some((r) => r.key === key)) {
    throw new ChainRetryError(`node ${node.name}: no refusal "${key}" on the agent's list`, 'NO_SUCH_REFUSAL');
  }
  if (!confirm) {
    const windowSec = (await chainProbeSettings())?.rollbackSec ?? CHAIN_ROLLBACK_WINDOW_DEFAULT_SECONDS;
    throw new ChainRestartRequiredError(
      [{ id: node.id, name: node.name, action: await retryAction(node), rollback: agentRollsBack(node.agentFeatures) }],
      windowSec,
      { subject: 'Retrying', repeat: 'Repeat the request' },
    );
  }
  try {
    await new NodeTransport({ address: node.address }).retryChain(key);
  } catch (err) {
    if (err instanceof NodeRequestError && err.status === 404) {
      throw new ChainRetryError(`node ${node.name}: the agent has no /chain/retry, update it`, 'UPDATE_AGENT');
    }
    throw new ChainRetryError(`node ${node.name}: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`, 'NODE_FAILED');
  }
  getLogger().info({ event: 'node.chain.retry', nodeId: node.id, nodeName: node.name, key }, '[chain] refusal taken off, pushing');
  await enqueueNodePush(node.id);
  return { key, pushed: true };
}
