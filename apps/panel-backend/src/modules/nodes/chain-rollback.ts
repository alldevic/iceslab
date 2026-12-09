import { AGENT_FEATURE_CHAIN_RETRY, type ChainRollback, type StoredChainStatus } from '@iceslab/shared';
import { chainWorthWriting } from './chain-links.js';
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../prisma.js';
import { eventBus } from '../../lib/infra/event-bus.js';

/**
 * 25.3: a chain block the agent gave up. The agent keeps running what it ran before and says so twice:
 * in the answer to the push that carried the block (500 `ADAPTER_FAILED`, `chainRolledBack`) and in
 * /healthz (`chain.rolledBack`, which the poll stores in `nodes.chain_status` as it stores the rest of the
 * block). A rollback is one fact however many times it is read, so the message goes out once per key
 * (`rollbackKey`: the hash of the block that runs and the `at`), and the key is kept on the node
 * (`chain_status.rollbackAnnounced`).
 *
 * 26.3: every write of `chain_status` goes through `storeChainStatus`, under a row lock, so a poll and a push
 * (and two polls) read the row they write, never a copy that the other has changed. A rollback is kept while
 * the node's `chainSentHash` is the one it was stored with: an agent that restarted reads its refusals
 * lazily and for a while answers without `rolledBack`, which says nothing about the block having come up.
 *
 * 27.2: the same `at` is the same fact, so a second sight of it (a poll that read before a push, a push after a
 * poll) keeps the hash it was stored with and its announcement key, instead of moving them to the hash the node
 * has now (that stuck the card after a new block came up and said the rollback twice); `chain: null` between two
 * answers with the same rollback keeps the row. An agent with `chain-retry` reports a rollback in /healthz at
 * once after a restart, so its answer without `rolledBack` and without `refused` is a rollback that is gone.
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

/** What the announcement is told apart by: the block that runs (its hash on the node) and when the agent gave up. */
export function rollbackKey(sentHash: string | null, at: string): string {
  return `${sentHash ?? ''}|${at}`;
}

/** Said once per `rollbackKey`; the event bus carries it to Telegram and the webhooks. */
async function emitChainRollback(node: { id: string; name: string }, rollback: ChainRollback): Promise<void> {
  eventBus.emit('cascade.chain-rolled-back', {
    nodeId: node.id,
    nodeName: node.name,
    reason: String(rollback.reason ?? ''),
    at: rollback.at,
    cascades: await cascadesOfNode(node.id).catch(() => []),
  });
}

const validRollback = (r: ChainRollback | undefined): r is ChainRollback => !!r && typeof r.at === 'string' && r.at !== '';

/**
 * `fresh` is what the agent said (null: it has no chain; undefined: no news, only a rollback from a push
 * answer may be merged). Merges it with the row as it stands NOW (a lock is held on it), keeps a rollback
 * the agent stopped saying while no new block was pushed, and returns the rollback to announce, if it is new.
 * `pushed`: the rollback of a push answer, which the agent said and the poll has not yet.
 */
export async function storeChainStatus(
  node: { id: string; name: string },
  fresh: StoredChainStatus | null | undefined,
  pushed?: ChainRollback,
  /** The features the agent reports (or the stored ones): `chain-retry` makes its silence about a rollback a fact. */
  features: readonly string[] = [],
): Promise<boolean> {
  let announce: ChainRollback | undefined;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM nodes WHERE id = ${node.id}::uuid FOR UPDATE`;
    const row = await tx.node.findUnique({ where: { id: node.id }, select: { chainStatus: true, chainSentHash: true } });
    if (!row) return;
    const cur = (row.chainStatus as StoredChainStatus | null) ?? null;
    const sentHash = row.chainSentHash ?? null;
    if (fresh === null && !pushed) {
      // Not a word about the chain between two answers that carry the same rollback: keep the row (and the key).
      // 28.2: only for an agent that may have forgotten it. One with `chain-retry` reports its rollback and its
      // refusals in /healthz at once after a restart (it restores them from disk), so `chain: null` from it is
      // no lost word but "no chain on the node at all", and the row, rollback included, goes. The row is kept
      // for older agents alone: they forget the rollback on a restart and answer `chain: null` meanwhile.
      if (cur?.rolledBack && (cur.rolledBackSentHash ?? null) === sentHash && !features.includes(AGENT_FEATURE_CHAIN_RETRY)) return;
      if (cur !== null) await tx.node.update({ where: { id: node.id }, data: { chainStatus: Prisma.DbNull } });
      return;
    }
    if (fresh === undefined && !pushed) return;
    // No block stored yet (no poll since the first chain push): the rollback of the push answer makes one,
    // so the fact is on the card at once and the poll that follows finds the key already announced.
    const base: StoredChainStatus = fresh ?? cur ?? { running: false, reservedPorts: [] };
    const next: StoredChainStatus = { ...base };
    delete next.rolledBack;
    delete next.rolledBackSentHash;
    const said = validRollback(fresh?.rolledBack) ? fresh.rolledBack : validRollback(pushed) ? pushed : undefined;
    // The hash the rollback belongs to: the one stored with it while it is the same `at`.
    let hashOf: string | null = sentHash;
    if (said) {
      next.rolledBack = said;
      if (cur?.rolledBack?.at === said.at && cur.rolledBackSentHash !== undefined) hashOf = cur.rolledBackSentHash;
      next.rolledBackSentHash = hashOf;
    } else if (cur?.rolledBack && (cur.rolledBackSentHash ?? null) === sentHash) {
      // The agent's answer has no rollback but nothing was pushed since: it is still the fact, unless the agent
      // reports a rollback at once after a restart (`chain-retry`) and lists no refusal either: then it is gone.
      const cleared = fresh !== undefined && fresh !== null && features.includes(AGENT_FEATURE_CHAIN_RETRY) && !fresh.refused?.length;
      if (!cleared) {
        next.rolledBack = cur.rolledBack;
        next.rolledBackSentHash = sentHash;
      }
    }
    let announced = cur?.rollbackAnnounced;
    if (next.rolledBack) {
      const key = rollbackKey(hashOf, next.rolledBack.at);
      // A rollback stored before 26.3 has no key: the `at` it held was announced.
      if (announced === undefined && cur?.rolledBack?.at === next.rolledBack.at) announced = key;
      if (key !== announced) {
        announced = key;
        announce = next.rolledBack;
      }
    }
    if (announced !== undefined) next.rollbackAnnounced = announced;
    if (chainWorthWriting(cur, next, Date.now())) {
      await tx.node.update({ where: { id: node.id }, data: { chainStatus: next as unknown as Prisma.InputJsonValue } });
    }
  });
  if (announce) await emitChainRollback(node, announce);
  return announce !== undefined;
}

/**
 * 28.2: would the poll's answer change what is on the card? `chainWorthWriting` on the row without the panel's
 * own fields: `rollbackAnnounced` and `rolledBackSentHash` live only in the stored row (the agent never says them),
 * so compared as they are, a node with a rollback on the card differed from every answer and opened a
 * `storeChainStatus` transaction at every poll. Also the rule `storeChainStatus` applies to a rollback the agent
 * stopped saying: while no block was pushed since, and an agent without `chain-retry` (or one that still lists a
 * refusal), the stored rollback stays, so its absence is no news.
 */
export function chainChangedByPoll(
  stored: StoredChainStatus | null,
  fresh: StoredChainStatus | null | undefined,
  sentHash: string | null,
  features: readonly string[],
  nowMs: number,
): boolean {
  if (fresh === undefined) return false;
  const holds = !!stored?.rolledBack && (stored.rolledBackSentHash ?? null) === sentHash;
  const retries = features.includes(AGENT_FEATURE_CHAIN_RETRY);
  if (fresh === null) return stored !== null && !(holds && !retries);
  if (!stored) return chainWorthWriting(stored, fresh, nowMs);
  const { rollbackAnnounced: _a, rolledBackSentHash: _h, ...own } = stored;
  void _a;
  void _h;
  const kept = holds && !fresh.rolledBack && !(retries && !fresh.refused?.length);
  return chainWorthWriting(own, kept ? { ...fresh, rolledBack: stored.rolledBack } : fresh, nowMs);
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
  await storeChainStatus(node, undefined, rollback);
}
