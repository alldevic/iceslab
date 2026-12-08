import { AGENT_FEATURE_CHAIN_RETRY, type StoredChainStatus } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import { getLogger } from '../../lib/infra/logger.js';
import { enqueueNodePush } from '../inbounds/inbounds.queue.js';
import { NodeRequestError, NodeTransport } from './nodes.transport.js';

/**
 * 26.3: "Retry the chain config". The agent keeps a chain block it gave up on (`chain.refused` of /healthz,
 * a row per refusal with its `key`) and does not try it again by itself. `POST /chain/retry {key}` takes
 * one refusal off the list (`"all"`: every one); the panel then pushes at once, so the block is tried
 * now, not at the next change.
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

export async function retryNodeChain(nodeId: string, key: string): Promise<{ key: string; pushed: true }> {
  const node = await prisma.node.findFirst({
    where: { id: nodeId, deletedAt: null },
    select: { id: true, name: true, address: true, agentFeatures: true, chainStatus: true },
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
