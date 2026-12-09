import {
  DEFAULT_LINK_CONGESTION,
  DEFAULT_LINK_UNDERLAY,
  LINK_CONGESTIONS,
  LINK_UNDERLAYS,
  type LinkCongestion,
  type LinkUnderlay,
} from '@iceslab/shared';
import { api } from '@/lib/net/client';

export type CascadeProtocol =
  | 'xray' | 'hysteria' | 'amneziawg' | 'naive' | 'shadowsocks' | 'mtproto' | 'mieru'
  | 'tuic' | 'anytls' | 'shadowtls' | 'wireguard';

/** 'chain' (sequential) or 'balancer' (one entry, N latency-balanced exits). */
export type CascadeMode = 'chain' | 'balancer';

/**
 * Ячейка ноги: чем один шаг пути говорит со следующим.
 *
 * Фаза 5 расширяет список с двух до четырёх. `hy2` и `tuic` объявлены здесь
 * ЗАРАНЕЕ, но панель не считает их рабочими, пока сервер не пришлёт таблицу
 * «ячейка -> движки»: имя в союзе это то, что мы умеем разобрать, а не то, что
 * нода умеет поднять. См. `lib/domain/linkCells.ts`.
 */
export type LinkCell = 'vless' | 'shadowsocks' | 'hy2' | 'tuic';

/**
 * Управление перегрузкой у tuic-ноги: список и дефолт КОНТРАКТА, не свои.
 *
 * Список спрошен у движка, а не вычитан со страницы: sing-box 1.13.14 отвечает
 * «unknown congestion control algorithm: brutal» и принимает ровно эти три.
 * Своей копии здесь больше нет: копия расходится молча, потому что СОСТАВ
 * перечисления TypeScript не сторожит по построению. Дефолт приехал оттуда же,
 * и по той же причине: экран печатает им обещание СЕРВЕРА, а обещание,
 * написанное дважды, ещё неделю говорит `bbr` после того, как сервер начал
 * выдавать другое.
 *
 * Имён у этих значений два, и это два СЛОЯ, а не два имени одного:
 * `linkParams.congestion` это наш API оператору, `congestionControl` у
 * пользовательского tuic-инбаунда это зеркало ключа движка. Экран знает только
 * первое. См. шапку `LINK_CONGESTIONS` в `packages/shared/src/transport.ts`.
 */
export { DEFAULT_LINK_CONGESTION, LINK_CONGESTIONS };
export type { LinkCongestion };

/**
 * Настройки ноги сверх выбора ячейки.
 *
 * ⚠ `congestion` есть ТОЛЬКО у tuic. sing-box 1.13.14 отвергает
 * `congestion_control` на hysteria2 при разборе конфига, то есть поле там не
 * игнорируется, а роняет ногу; скорость у hy2 это Brutal, и он задаётся парой
 * чисел про полосу, а не именем алгоритма. Показывать оператору селектор,
 * который положит конфиг на ноде, пока панель пишет «сохранено», нельзя.
 *
 * `obfsPassword` здесь НЕТ намеренно: соль Salamander рождает панель, как и
 * остальные креды линка. Оператор, печатающий её руками, напечатает слабую, и
 * согласовывать её ему не с чем.
 */
export interface LinkParams {
  congestion?: LinkCongestion;
  /**
   * На чём едет нога, фаза 8 (d94b2b2): `direct` через интернет, `awg` внутри
   * туннеля AmneziaWG между двумя нодами. Нет ключа = direct; у направления
   * без ключа берётся значение последней позиции, как у ячейки.
   *
   * ⚠ `linkParams` одна колонка и заменяется ЦЕЛИКОМ: правка congestion без
   * underlay его сотрёт. Поэтому экран мёржит правку в хранимый объект и шлёт
   * его целиком.
   */
  underlay?: LinkUnderlay;
}
export { DEFAULT_LINK_UNDERLAY, LINK_UNDERLAYS };
export type { LinkUnderlay };

/**
 * 23.3: резервный линк шага, как его отдаёт сервер. Ранг это место в списке
 * (1..3), порт сервер считает сам: 24000 + 10 * ранг + номер шага. Только
 * ячейка и, у tuic, congestion: ключи, подложка и порт не задаются.
 */
export interface BackupLink {
  linkProtocol: LinkCell;
  linkParams: { congestion?: LinkCongestion } | null;
  /** Только чтение: назначает сервер, обратно не уходит никогда. */
  port: number;
}

/** Резервный линк в запросе: без порта. */
export interface BackupLinkInput {
  linkProtocol: LinkCell;
  linkParams?: { congestion?: LinkCongestion } | null;
}

export interface CascadeHop {
  id: string;
  nodeId: string;
  nodeName: string;
  position: number;
  entryProtocol: string | null;
  linkProtocol: string | null;
}

/**
 * One step of the path as the API now answers it: a POOL of interchangeable
 * nodes rather than a single machine. Position 0 is the entry.
 */
export interface CascadePosition {
  position: number;
  nodeIds: string[];
  entryProtocol: string | null;
  /**
   * 21.1: все протоколы входа позиции 0, в каноническом порядке (xray первым);
   * `entryProtocol` это первый из них, основной. `undefined` у сервера старше
   * поля (тогда протокол один, и это `entryProtocol`), пусто у позиций, кроме
   * входной. Читать через `entryProtocolsOf`, а не напрямую.
   */
  entryProtocols?: string[];
  linkProtocol: string | null;
  /** Настройки ноги этой позиции, фаза 5. Те же три значения, что у
   *  направления: `undefined` это «сервер не отдаёт», `null` это «пусто». */
  linkParams?: LinkParams | null;
  /**
   * 23.3: резервные линки ноги этой позиции, до трёх. `null` это «нет».
   * `undefined` у сервера старше поля (CASCADE_DTO_FIELDS
   * `positions[].backupLinks`): экран прячет блок и ничего не шлёт.
   */
  backupLinks?: BackupLink[] | null;
}

/**
 * A way out of the cascade. The identity is `id`, not the nodes behind it: the
 * pool can be swapped whole and the direction stays the same direction.
 *
 * ⚠ `tag` is the number that lives inside every client's UUID and gates squad
 * access. The panel issues it and never reuses it, so it is read-only here and
 * must NOT be sent back. What must be sent back is `id` - see
 * CascadeDirectionInput.
 */
export interface CascadeDirection {
  id: string;
  tag: number;
  countryCode: string;
  /** Закреплённое оператором имя линии (11.3), `null` = вычисляется. `undefined`
   *  у сервера старше поля (CASCADE_DTO_FIELDS `directions[].label`). */
  label?: string | null;
  /** Что клиент подписчика показывает для этой линии: закреплённое или
   *  вычисленное имя, как его отдаёт подписка. */
  lineLabel?: string;
  /** Пусто ровно тогда, когда направление стоит на именованном выходе (фаза
   *  10, d28cc14). Старая строка без нод и без выхода не обслуживается. */
  nodeIds: string[];
  /** Именованный выход вместо пула нод (фаза 10), `null` = пул. `undefined`
   *  у сервера старше поля (CASCADE_DTO_FIELDS `directions[].outboundId`). */
  outboundId?: string | null;
  /**
   * Нога до этого выхода, фаза 5.
   *
   * ⚠ ТРИ значения, и первые два разные. `undefined` это «сервер поля ещё не
   * отдаёт», то есть фаза 5 не доехала: экран показывает ногу заблокированной с
   * подписью про фазу 5 и ничего не шлёт. `null` это «поле есть, ячейка не
   * выбрана», и тогда направление идёт ячейкой входа. Прочитать одно как
   * другое значит либо запереть рабочую настройку, либо обещать настройку,
   * которой на сервере нет.
   */
  linkProtocol?: LinkCell | null;
  linkParams?: LinkParams | null;
  /**
   * 23.3: резервные линки последней ноги. `null` это «как у последней
   * позиции», `[]` это «у этого направления нет, что бы ни говорила позиция».
   */
  backupLinks?: BackupLink[] | null;
  /**
   * Порт ноги на ПРИНИМАЮЩЕЙ ноде направления.
   *
   * ⚠ Только чтение: его назначает сервер (24000 + номер последнего шага), и
   * обратно он не отправляется НИКОГДА. `null` пока каскад не сохранён,
   * `undefined` пока сервер поля не отдаёт.
   */
  linkPort?: number | null;
}

/** Одна переименованная линия: её тег (у Auto это 65535) и два имени, которые
 *  клиент подписчика теперь держит рядом. */
export interface CascadeLineRename {
  tag: number;
  before: string;
  after: string;
}

export interface LinkCamouflage {
  serverName: string;
  dest?: string;
}

export interface CascadeLinkTarget {
  fromNodeId: string;
  toNodeId: string;
  directionTag: number;
  serverName: string;
  dest: string;
}

export interface Cascade {
  id: string;
  name: string;
  enabled: boolean;
  mode: CascadeMode;
  /** Hide the cascade's non-entry nodes from the raw subscription (default). */
  hideHopsFromSub: boolean;
  /** Offer the Auto line: one profile that names no direction and lets the
   *  entry pick the fastest exit by measured RTT. */
  autoProfile: boolean;
  /** Закреплённое имя линии Auto (11.3), `null` = вычисляется, `undefined` у
   *  сервера старше поля. */
  autoLabel?: string | null;
  /** Имя линии Auto в клиенте подписчика, закреплённое или вычисленное. */
  autoLineLabel?: string;
  /**
   * 23.1: цель маскировки REALITY для НОВЫХ линков каскада. `null` = по
   * умолчанию (`linkCamouflageDefault`), `undefined` у сервера старше поля.
   * Стоящие линки держат свою цель (`linkTargets`) и сходят с неё только при
   * смене этой настройки.
   */
  linkCamouflage?: LinkCamouflage | null;
  linkCamouflageDefault?: string;
  /** Цель, которую держит каждый vless-линк сейчас (не ключи). */
  linkTargets?: CascadeLinkTarget[];
  /** Только в ответе на сохранение: линии, сменившие имя для подписчиков. */
  lineRenames?: CascadeLineRename[];
  hops: CascadeHop[];
  /** v4 shape (2026-08-04). Always present; EMPTY means the cascade predates
   *  the move and is still described by `hops`. */
  positions: CascadePosition[];
  directions: CascadeDirection[];
  /**
   * The tag the next new direction will get. Cannot be derived on this side:
   * tags are never reused, so after a direction is deleted `max(tag) + 1` names
   * a number that is already spent. Read it, never compute it.
   */
  nextDirectionTag: number;
  /** AmneziaWG tunnels under the legs (phase 8.3). Absent on a server older
   *  than the field; empty when no leg rides a tunnel. */
  tunnels?: CascadeTunnel[];
  /**
   * Политика входа (Ф9.3, 794441c): одна route-политика для всех, кто входит
   * не xray-ом и политику сам не выбирает (hysteria, позже AWG). Три значения:
   * ключа нет = сервер старше поля, `null` = не задана, объект = задана.
   */
  entryPolicy?: { id: string; name: string; ordinal: number } | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * One AmneziaWG tunnel under a cascade leg (Ф8.3). Read-only: minted on save
 * from `linkParams.underlay`, re-keyed only by rotateCascadeTunnels. No key
 * travels here.
 */
export interface CascadeTunnel {
  fromNodeId: string;
  toNodeId: string;
  /** `awg-l<n>`, the same on both ends. */
  iface: string;
  /** The /30 and the two inner addresses. */
  network: string;
  fromAddress: string;
  toAddress: string;
  /** UDP, on the receiving end. */
  port: number;
  /** The receiving node's link port stays open to the internet: a leg into it
   *  rides without a tunnel, and a wildcard listener and an inner one cannot
   *  share a port. */
  publicLinkPortOpen: boolean;
}

/* ───── Cascades, v4 shape ──────────────────────────────────────────────────
 * The panel describes a cascade as positions and directions rather than hops:
 * a position is a POOL of nodes that all do the same job, and a direction is a
 * way out that owns a tag for good, whatever nodes currently sit under it.
 *
 * The API still speaks the older `hops` shape, so the write below is held
 * behind the flag until it lands. Everything above it (types, form, preview)
 * is already in the new shape, and flipping the flag is the whole migration on
 * this side.
 */

/** One step of the path. Every node in the pool does the same job in parallel. */
export interface CascadePositionInput {
  nodeIds: string[];
  position: number;
  /** Entry only: the core clients dial. With `entryProtocols` it is the first of them (the primary): both are sent, equal. */
  entryProtocol?: CascadeProtocol;
  /** Entry only, 21.1: every protocol the entry serves (1-8, no repeats). */
  entryProtocols?: CascadeProtocol[];
  /**
   * ЯЧЕЙКА, которой эта позиция говорит со следующей. У выходной позиции её
   * нет. Строка, а не `CascadeProtocol`: словари ячеек и протоколов нод разные,
   * и совпадали они, пока ячеек было две.
   */
  linkProtocol?: string;
  /**
   * Настройки ноги этой позиции (Ф5.9). Отправляются ТОЛЬКО если оператор их
   * правил: у сервера отсутствие ключа значит «не трогай», `null` значит
   * «сбросить». Правило то же, что у направления.
   */
  linkParams?: LinkParams | null;
  /**
   * 23.3: резервные линки ноги этой позиции. Нет ключа: не трогать; `null` или
   * `[]`: снять все. Номер позиции и есть ключ (как у `linkParams`).
   */
  backupLinks?: BackupLinkInput[] | null;
}

/**
 * A way out of the cascade, on the way in.
 *
 * ⚠ `id` is what keeps the tag. Send it back for every direction that already
 * exists: a direction that arrives without one is treated as new, gets a fresh
 * tag, and everyone holding a link to the old one silently lands in another
 * country. The API does have a fallback that matches on the node set, but it
 * stops helping exactly when the pool is edited, which is the ordinary case.
 *
 * `tag` is deliberately absent: the panel issues tags and never reuses them, so
 * sending one back could only ever contradict the server.
 */
export interface CascadeDirectionInput {
  /** Omit only for a direction being created right now. */
  id?: string;
  countryCode: string;
  nodeIds: string[];
  /** Закреплённое имя линии (11.3). Нет ключа: не трогать; пустая строка или
   *  `null`: снять закрепление; строка: закрепить. */
  label?: string | null;
  /**
   * Нога направления. Отправляются ТОЛЬКО если оператор их правил.
   *
   * Правило то же, что стоило подписки в инциденте 2026-07-31: экран не шлёт
   * список или настройку, которую не редактировал. Здесь это особенно дёшево
   * сломать, потому что до фазы 5 полей нет вовсе, и отправленный `null`
   * означал бы «сбросить ячейку», а не «я про неё ничего не знаю».
   *
   * `linkPort` здесь отсутствует намеренно: его назначает сервер.
   */
  linkProtocol?: LinkCell | null;
  linkParams?: LinkParams | null;
  /** 23.3: нет ключа: не трогать; `null`: как у последней позиции; `[]`: нет. */
  backupLinks?: BackupLinkInput[] | null;
  /** Фаза 10: выход вместо пула. Нет ключа: не трогать; при переводе уходят
   *  оба ключа, у оставляемого `null` или `[]`. */
  outboundId?: string | null;
}

export interface CreateCascadeV4Input {
  name: string;
  enabled?: boolean;
  hideHopsFromSub?: boolean;
  autoProfile?: boolean;
  /** Закреплённое имя линии Auto, те же три значения, что у `label`. */
  autoLabel?: string | null;
  positions: CascadePositionInput[];
  directions: CascadeDirectionInput[];
  /**
   * Политика входа. Create: отсутствие = нет. Update: отсутствие = не править,
   * `null` = снять, id = поставить. Уходит только если оператор её правил.
   */
  entryPolicyId?: string | null;
  /** 23.1: Update: нет ключа = не править, `null` = по умолчанию. */
  linkCamouflage?: LinkCamouflage | null;
}

export type UpdateCascadeV4Input = Partial<CreateCascadeV4Input> & {
  /**
   * Согласие на смену входа, которая снимает каскад с профилей входных нод
   * (фаза 6, ответ 409 `ENTRY_CHANGE_DROPS_USERS`). Только `true` и только
   * после явного подтверждения оператором; по умолчанию ключа нет вовсе.
   */
  confirmEntryChange?: true;
  /**
   * 23.5: согласие на сохранение, которое перезапустит цепочку на нодах (409
   * `CHAIN_RESTART_REQUIRED`). Один запрос, как и флаг выше.
   */
  confirmChainRestart?: boolean;
};

/**
 * 23.5: 409 `CHAIN_RESTART_REQUIRED` of a cascade or a settings save: whose chain restarts.
 * 25.3: per node `restart` (a few seconds of dropped connections) or `stop` (the chain is withdrawn for good);
 * `moved`: a node of another cascade the save moves; `rollbackSeconds`: how long a config that does not come
 * up keeps the connections down before the agent gives it up.
 */
export interface ChainRestartNode {
  id: string;
  name: string;
  /** 28.2: `none`: только повтор отказа это говорит: отправляемый блок уже работает, перезапуска не будет. */
  action: 'restart' | 'stop' | 'none';
  moved?: boolean;
  /** 26.3: агент узла вернёт прежний конфиг, если новый не поднимется. `false`: не вернёт. Нет поля: сервер старше 26.3, считаем, что вернёт (так он и писал). */
  rollback?: boolean;
}

export interface ChainRestartRefusal {
  nodes: ChainRestartNode[];
  seconds: number;
  rollbackSeconds: number;
}

export function refusedChainRestart(err: unknown): ChainRestartRefusal | null {
  if (!err || typeof err !== 'object') return null;
  const res = (err as { response?: { status?: number; data?: unknown } }).response;
  if (!res || res.status !== 409) return null;
  const data = res.data as { error?: string; nodes?: unknown; estimatedDropSeconds?: unknown; rollbackWindowSeconds?: unknown } | undefined;
  if (!data || data.error !== 'CHAIN_RESTART_REQUIRED' || !Array.isArray(data.nodes)) return null;
  const nodes = data.nodes
    .filter((n): n is { id: string; name: string; action?: unknown; moved?: unknown; rollback?: unknown } => !!n && typeof n === 'object' && typeof (n as { name?: unknown }).name === 'string')
    // A server before 25.3 names no action: a restart, as it always said.
    .map((n) => ({ id: String(n.id), name: n.name, action: n.action === 'stop' ? ('stop' as const) : n.action === 'none' ? ('none' as const) : ('restart' as const), ...(n.moved === true ? { moved: true } : {}), ...(typeof n.rollback === 'boolean' ? { rollback: n.rollback } : {}) }));
  return {
    nodes,
    seconds: typeof data.estimatedDropSeconds === 'number' ? data.estimatedDropSeconds : 5,
    rollbackSeconds: typeof data.rollbackWindowSeconds === 'number' && data.rollbackWindowSeconds > 0 ? data.rollbackWindowSeconds : 45,
  };
}

/** The API's own sentence when it refuses a shape it cannot store. Input
 *  checked first: whatever onError hands over, null included, is not trusted. */
export function cascadeShapeError(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const res = (err as { response?: unknown }).response;
  if (!res || typeof res !== 'object') return null;
  const { status, data } = res as { status?: unknown; data?: unknown };
  if (status !== 400 || !data || typeof data !== 'object') return null;
  const { message } = data as { message?: unknown };
  return typeof message === 'string' && message !== '' ? message : null;
}

/**
 * 24.6: the camouflage target the server refused, in the panel's words (ru/en)
 * and not the API's English sentence. Two shapes:
 *   409 LINK_CAMOUFLAGE_REFUSED { serverName, reasonCode, reasonArg, largest,
 *       limit, suggestions }: the target cannot carry a REALITY handshake;
 *   400 VALIDATION_ERROR with an issue at `linkCamouflage.*` whose message is
 *       one of the LINK_* codes (the name or the `host:port` has a bad shape).
 * Input checked first; null is "not this refusal" and the caller goes on.
 */
// Literal keys on purpose: the screens' key scan reads `t('...')` calls.
function camouflageIssueWords(code: string, t: (key: string) => string): string | null {
  switch (code) {
    case 'LINK_DEST_FORMAT':
      return t('cascadeEdit.camouflageIssue.LINK_DEST_FORMAT');
    case 'LINK_DEST_HOST':
      return t('cascadeEdit.camouflageIssue.LINK_DEST_HOST');
    case 'LINK_DEST_PORT':
      return t('cascadeEdit.camouflageIssue.LINK_DEST_PORT');
    case 'LINK_SERVER_NAME':
      return t('cascadeEdit.camouflageIssue.LINK_SERVER_NAME');
    default:
      return null;
  }
}

function camouflageReasonWords(code: unknown, t: (key: string, opts?: Record<string, string>) => string, o: Record<string, string>): string {
  switch (code) {
    case 'ALERT':
      return t('cascadeEdit.camouflageReason.ALERT', o);
    case 'NO_SERVER_HELLO':
      return t('cascadeEdit.camouflageReason.NO_SERVER_HELLO', o);
    case 'HELLO_RETRY':
      return t('cascadeEdit.camouflageReason.HELLO_RETRY', o);
    case 'NOT_TLS13':
      return t('cascadeEdit.camouflageReason.NOT_TLS13', o);
    case 'KEY_SHARE_GROUP':
      return t('cascadeEdit.camouflageReason.KEY_SHARE_GROUP', o);
    case 'RECORD_TOO_LARGE':
      return t('cascadeEdit.camouflageReason.RECORD_TOO_LARGE', o);
    default:
      return t('cascadeEdit.camouflageReason.UNKNOWN', o);
  }
}

export function linkCamouflageRefusal(err: unknown, t: (key: string, opts?: Record<string, string>) => string): string | null {
  if (!err || typeof err !== 'object') return null;
  const res = (err as { response?: unknown }).response;
  if (!res || typeof res !== 'object') return null;
  const { status, data } = res as { status?: unknown; data?: unknown };
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (status === 409 && d.error === 'LINK_CAMOUFLAGE_REFUSED') {
    const num = (v: unknown) => (typeof v === 'number' ? String(v) : '?');
    const reason = camouflageReasonWords(d.reasonCode, t, {
      arg: typeof d.reasonArg === 'string' || typeof d.reasonArg === 'number' ? String(d.reasonArg) : '',
      largest: num(d.largest),
      limit: num(d.limit),
      suggestions: Array.isArray(d.suggestions) ? d.suggestions.filter((s) => typeof s === 'string').join(', ') : '',
    });
    return t('cascadeEdit.camouflageRefused', { name: typeof d.serverName === 'string' ? d.serverName : '', reason });
  }
  if (status === 400 && d.error === 'VALIDATION_ERROR' && Array.isArray(d.issues)) {
    for (const i of d.issues as { path?: unknown; message?: unknown }[]) {
      if (!i || !Array.isArray(i.path) || i.path[0] !== 'linkCamouflage') continue;
      const words = typeof i.message === 'string' ? camouflageIssueWords(i.message, t) : null;
      if (words) return words;
    }
  }
  return null;
}

/**
 * The server's refusal to switch a cascade on, in its own words (A-126).
 *
 * Since 1bf18ca switching a cascade on runs the topology gates on the stored
 * cascade, so `{ enabled: true }` alone can be refused: 400 INVALID for a
 * node that is gone, or any of the gate codes (CELL_NOT_CARRIED and the rest)
 * with a message that names the node. The card keeps the cascade drawn as off
 * (it never flips before the server answers) and puts these words under it.
 *
 * Input checked first. Null means "not a refusal the server explained": a
 * network failure or a 5xx stays a toast.
 */
export function cascadeToggleRefusal(err: unknown): { code: string; message: string } | null {
  if (!err || typeof err !== 'object') return null;
  const res = (err as { response?: unknown }).response;
  if (!res || typeof res !== 'object') return null;
  const { status, data } = res as { status?: unknown; data?: unknown };
  if (typeof status !== 'number' || status < 400 || status >= 500 || !data || typeof data !== 'object') return null;
  const { error, message } = data as { error?: unknown; message?: unknown };
  if (typeof message !== 'string' || message === '') return null;
  return { code: typeof error === 'string' ? error : '', message };
}

/**
 * Why a delete did not happen (spec frontend-cascades). The server refuses one
 * way today, 404 NOT_FOUND: someone else deleted the cascade first, so what the
 * operator wanted is already true and is said as such, not as a failure. Any
 * other 4xx with a sentence is said in the server's words. Null: nothing the
 * server explained (network, 5xx), which stays a toast.
 */
export type CascadeDeleteRefusal = { kind: 'gone' } | { kind: 'refused'; code: string; message: string };

export function cascadeDeleteRefusal(err: unknown): CascadeDeleteRefusal | null {
  if (!err || typeof err !== 'object') return null;
  const res = (err as { response?: unknown }).response;
  if (!res || typeof res !== 'object') return null;
  const { status, data } = res as { status?: unknown; data?: unknown };
  if (typeof status !== 'number' || status < 400 || status >= 500) return null;
  const { error, message } = (data && typeof data === 'object' ? data : {}) as { error?: unknown; message?: unknown };
  if (status === 404 && error === 'NOT_FOUND') return { kind: 'gone' };
  if (typeof message !== 'string' || message === '') return null;
  return { kind: 'refused', code: typeof error === 'string' ? error : '', message };
}

/**
 * A-101 (BACK 7c5e3ed7): a node carries one ENABLED cascade. The server
 * refuses 409 NODE_IN_OTHER_CASCADE { nodeName, cascadeId, cascadeName } when
 * a save would put a node of an enabled cascade into a second enabled one:
 * on create of an enabled cascade, on an edit that changes its members
 * (hops, positions, directions), and on switching one on. A rename alone
 * passes. Input checked first; without the node or the other cascade named
 * the refusal is not read here (the server's sentence still says it).
 */
export interface NodeInOtherCascade {
  nodeName: string;
  cascadeId: string | null;
  cascadeName: string;
}

export function nodeInOtherCascadeRefusal(err: unknown): NodeInOtherCascade | null {
  if (!err || typeof err !== 'object') return null;
  const res = (err as { response?: unknown }).response;
  if (!res || typeof res !== 'object') return null;
  const { status, data } = res as { status?: unknown; data?: unknown };
  if (status !== 409 || !data || typeof data !== 'object') return null;
  const d = data as { error?: unknown; nodeName?: unknown; cascadeId?: unknown; cascadeName?: unknown };
  if (d.error !== 'NODE_IN_OTHER_CASCADE') return null;
  if (typeof d.nodeName !== 'string' || d.nodeName === '') return null;
  if (typeof d.cascadeName !== 'string' || d.cascadeName === '') return null;
  return {
    nodeName: d.nodeName,
    cascadeId: typeof d.cascadeId === 'string' && d.cascadeId !== '' ? d.cascadeId : null,
    cascadeName: d.cascadeName,
  };
}

/** The refusal in the panel's words, one sentence for create, edit and the toggle. */
export function nodeInOtherCascadeWords(r: NodeInOtherCascade, t: (key: string, opts?: Record<string, string>) => string): string {
  return t('cascades.nodeInOtherCascade', { node: r.nodeName, cascade: r.cascadeName });
}

export async function createCascadeV4(input: CreateCascadeV4Input): Promise<Cascade> {
  const { data } = await api.post<Cascade>('/api/cascades', input);
  return data;
}

export async function updateCascadeV4(id: string, input: UpdateCascadeV4Input): Promise<Cascade> {
  const { data } = await api.put<Cascade>(`/api/cascades/${id}`, input);
  return data;
}

/**
 * Список каскадов. `fields`: имена необязательных ключей DTO, которые сервер
 * отдаёт (CASCADE_DTO_FIELDS, Ф9.3), по образцу нод (E29). Отвечает на «знает
 * ли сервер поле» и при пустом списке каскадов.
 */
export async function listCascades(): Promise<{ cascades: Cascade[]; fields?: string[] }> {
  const { data } = await api.get<{ cascades: Cascade[]; fields?: string[] }>('/api/cascades');
  return data;
}

/**
 * The switch on the cascade list: one key, nothing else. A narrow call with an
 * honest body rather than the whole update input, so the list cannot send what
 * it does not edit.
 */
export async function setCascadeEnabled(id: string, enabled: boolean): Promise<Cascade> {
  const { data } = await api.put<Cascade>(`/api/cascades/${id}`, { enabled });
  return data;
}

export interface CascadeHopStatus {
  nodeId: string;
  name: string;
  /** The node acknowledged an inbound push made after this cascade was saved. */
  applied: boolean;
  online: boolean;
  /** Почему хоп не несёт каскад, словами агента (E46, 3962886), null = не
   *  сломан. Нет ключа: сервер старше поля. */
  broken?: string | null;
}

export interface CascadeStatus {
  /** С E46 false при любом broken. */
  done: boolean;
  /** Первый сломанный хоп одной фразой «<нода>: <причина>», null = нет. */
  broken?: string | null;
  hops: CascadeHopStatus[];
}

/** Provisioning state of a cascade's hops, polled after a save. */
/**
 * Re-key the AmneziaWG tunnels under the cascade's legs (phase 8.3): one node
 * pair, or every pair when `pair` is absent. Keys and obfuscation are minted
 * afresh; interface, /30 and port stay. Answers the cascade; 404
 * TUNNEL_NOT_FOUND for a pair it no longer has.
 */
export async function rotateCascadeTunnels(
  id: string,
  pair?: { fromNodeId: string; toNodeId: string },
): Promise<Cascade> {
  const { data } = await api.post<Cascade>(`/api/cascades/${id}/tunnels/rotate`, pair ?? {});
  return data;
}

export async function getCascadeStatus(id: string): Promise<CascadeStatus> {
  const { data } = await api.get<CascadeStatus>(`/api/cascades/${id}/status`);
  return data;
}

export async function deleteCascade(id: string): Promise<void> {
  await api.delete(`/api/cascades/${id}`);
}
