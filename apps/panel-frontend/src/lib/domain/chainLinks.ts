import type { Node } from '@/lib/domain/nodes';

/**
 * 23.4: состояние линков цепи, как его хранит панель (`chainStatus.linkStates`).
 *
 * Состояние up/down выведено сервером с гистерезисом; задержка, ошибки dial и
 * «выбран» это снимок на момент последней записи (смена состояния, смена
 * выбранного, раз в десять минут), а не живое чтение. Одиночная нога без
 * резерва в списке только пока она недоступна: отсутствие строки значит «нет
 * новостей», а не «исправна».
 */
export interface LinkState {
  tag: string;
  group?: string;
  state: 'up' | 'down';
  since: string;
  selected?: boolean;
  lastDelayMs?: number;
  consecutiveFails?: number;
  failedDials2m?: number;
  /** 23.8: группа участника ушла с основного, трафик несёт резерв. */
  failover?: boolean;
  switchedAt?: string;
}

export function linkStatesOf(node: Pick<Node, 'chainStatus'> | null | undefined): LinkState[] {
  const raw = (node?.chainStatus as { linkStates?: unknown } | null | undefined)?.linkStates;
  return Array.isArray(raw) ? (raw as LinkState[]).filter((l) => l && typeof l.tag === 'string') : [];
}

/** Недоступные линки ноды, по тегам. */
export function downLinkTags(node: Pick<Node, 'chainStatus'> | null | undefined): string[] {
  return linkStatesOf(node)
    .filter((l) => l.state === 'down')
    .map((l) => l.tag);
}

/** 23.8: группы нода держит на резерве: когда агент переключил последний раз (ISO), или null, если все на основных. */
export function failoverOf(node: Pick<Node, 'chainStatus'> | null | undefined): { switchedAt?: string } | null {
  const on = linkStatesOf(node).filter((l) => l.failover === true);
  if (on.length === 0) return null;
  const at = on.map((l) => l.switchedAt).filter((v): v is string => typeof v === 'string').sort().at(-1);
  return at !== undefined ? { switchedAt: at } : {};
}

/**
 * Ранг линка по тегу участника: `out-d1-0` основной (0), `out-d1-0-b2` резерв 2.
 * Одиночная нога это 0. 23.8: `out-d1-r2` это urltest пула ранга 2 под селектором.
 */
export function linkRank(tag: string): number {
  const m = /-[br](\d+)$/.exec(tag);
  return m ? Number(m[1]) : 0;
}

export interface StepLink extends LinkState {
  nodeId: string;
  nodeName: string;
}

/** Все линки, о которых молчат или говорят ноды шага (отправители). */
export function stepLinks(nodes: readonly (Node | undefined)[]): StepLink[] {
  const out: StepLink[] = [];
  for (const n of nodes) {
    if (!n) continue;
    for (const l of linkStatesOf(n)) out.push({ ...l, nodeId: n.id, nodeName: n.name });
  }
  return out;
}

/** Худшее состояние линков заданного ранга: недоступный, иначе выбранный, иначе первый. */
/** 23.8: резерв несёт трафик хотя бы у одного отправителя шага. */
export function stepOnBackup(links: readonly StepLink[]): boolean {
  return links.some((l) => l.failover === true);
}

export function rankLink(links: readonly StepLink[], rank: number): StepLink | undefined {
  const own = links.filter((l) => l.group !== undefined && linkRank(l.tag) === rank);
  return own.find((l) => l.state === 'down') ?? own.find((l) => l.selected) ?? own[0];
}
