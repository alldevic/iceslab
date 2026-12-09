import type { Node } from '@/lib/domain/nodes';
import { api } from '@/lib/net/client';

/**
 * 26.3: что сказать оператору про блок цепи, от которого агент отказался.
 *
 * Агент не пробует отвергнутый блок снова сам (26.1): отказ лежит у него на диске, пока блок не изменится или
 * оператор не попросит. Если агент умеет `chain-retry`, он отдаёт список отказов (`chain.refused`), и панель
 * ставит кнопку «Повторить конфиг цепочки» (снимает отказ и сразу шлёт конфиг). Без признака кнопки нет:
 * остаётся подсказка про ручное удаление `chain.refused` на ноде (27.2: только агенту `chain-rollback-2`: старший
 * агент (24.1) такого файла не знает).
 */
export interface ChainRefusalView {
  /** Что агент не пробует снова, по строкам. Пусто, когда сказать нечего. */
  rows: { key: string; at: string; reason: string }[];
  /** Агент умеет `POST /chain/retry`: кнопка есть. */
  canRetry: boolean;
}

export const AGENT_CHAIN_RETRY = 'chain-retry';
const AGENT_CHAIN_ROLLBACK_2 = 'chain-rollback-2';

export function chainRefusalView(
  node: Pick<Node, 'chainStatus'> & Partial<Pick<Node, 'agentFeatures' | 'status'>>,
): ChainRefusalView | null {
  const chain = node.chainStatus;
  if (!chain) return null;
  const canRetry = node.agentFeatures?.includes(AGENT_CHAIN_RETRY) === true;
  if (!canRetry && node.agentFeatures?.includes(AGENT_CHAIN_ROLLBACK_2) !== true) return null;
  const listed = Array.isArray(chain.refused)
    ? chain.refused.filter((r) => r && typeof r.key === 'string' && typeof r.reason === 'string' && typeof r.at === 'string')
    : [];
  if (listed.length > 0) return { rows: listed, canRetry };
  // Агент без `chain-retry` списка не отдаёт, но «вернул прежний» он говорит: отказ у него на диске остался.
  const rb = chain.rolledBack;
  if (!canRetry && rb && typeof rb.reason === 'string' && typeof rb.at === 'string') {
    return { rows: [{ key: 'all', at: rb.at, reason: rb.reason }], canRetry: false };
  }
  return null;
}

/** POST снимает отказ на агенте и ставит push в очередь; `key`: ключ строки отказа или `all`. */
export async function retryNodeChain(nodeId: string, key = 'all', confirmChainRestart = false): Promise<void> {
  await api.post(`/api/nodes/${nodeId}/chain/retry`, confirmChainRestart ? { key, confirmChainRestart: true } : { key }, { timeout: 20_000 });
}
