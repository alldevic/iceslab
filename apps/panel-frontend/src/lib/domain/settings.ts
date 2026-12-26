import type { DefaultSubscriptionFormat, DnsRule, RoutingPresetId } from '@iceslab/shared';
import { api } from '@/lib/net/client';

export interface ApiToken {
  id: string;
  name: string;
  scopes: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

/** POST /api/api-tokens response, includes the plaintext token ONCE.
 *  Panel never shows it again after this. */
export interface CreatedApiToken extends ApiToken {
  /** Plaintext bearer token, e.g. `icp_AbC123...`. Copy it now. */
  token: string;
}

export async function listApiTokens(): Promise<{ tokens: ApiToken[] }> {
  const { data } = await api.get<{ tokens: ApiToken[] }>('/api/api-tokens');
  return data;
}

export async function createApiToken(input: {
  name: string;
  scopes?: string[];
}): Promise<CreatedApiToken> {
  const { data } = await api.post<CreatedApiToken>('/api/api-tokens', input);
  return data;
}

export async function deleteApiToken(id: string): Promise<void> {
  await api.delete(`/api/api-tokens/${id}`);
}

export interface PublicSettings {
  brandName?: string;
}

/** Full settings dump (admin-only). Includes subscription metadata
 *  (slice S1, Profile-Title / Update-Interval / Support-URL / Announce). */
export interface AdminSettings extends PublicSettings {
  subscriptionProfileTitle?: string | null;
  subscriptionUpdateIntervalHours?: number;
  /** How many entries of each profile one subscription carries; 0 = all. */
  subscriptionEntryPoolSize?: number;
  subscriptionSupportUrl?: string | null;
  subscriptionAnnounceTemplate?: string | null;
  subscriptionRoutingPreset?: RoutingPresetId;
  /** 19.15: an own routing preset as the panel default (its id), stronger than `subscriptionRoutingPreset`; null = none. */
  subscriptionDefaultPresetId?: string | null;
  /** TLS-fragment - split the ClientHello in the Xray JSON format so SNI-DPI
   *  cannot match the handshake. Xray JSON only. */
  subscriptionTlsFragment?: boolean;
  /** Split routing for v2rayTun in a response header: the "direct" outbound
   *  tag; null = off. */
  subscriptionV2raytunRouting?: 'freedom' | 'direct' | null;
  /** Resolvers for the `DNS =` line of wg configs; null/empty = no line. */
  subscriptionWgDns?: string[] | null;
  /** Take `::/0` out of AllowedIPs in every wg config. */
  subscriptionWgDropIpv6?: boolean;
  /** List never-used wg tunnels among a buyer's devices (facade). */
  wgShowUnusedTunnels?: boolean;
  /** 22.4: the clock time windows are read by (IANA name); null = UTC. */
  panelTimezone?: string | null;
  /** 23.3: how the chain's groups probe and choose; null/absent = the built-in values (1m, 50 ms, 300 ms with a backup link). */
  chainProbeInterval?: string | null;
  chainProbeTolerance?: number | null;
  chainBackupTolerance?: number | null;
  /** 23.8: seconds a primary must be healthy before the agent returns a group to it; null/absent = 180. */
  linkReturnAfter?: number | null;
  /** 24.3: healthy probes in a row toward the return (1..20); null/absent = the agent's 3. */
  linkReturnProbes?: number | null;
  /** 24.3: cap of the back-off between returns, in probe intervals (1..16); null/absent = the agent's 4. */
  linkReturnBackoffMax?: number | null;
  /** 24.3: seconds the agent waits for a changed chain before the rollback (5..300); null/absent = not sent, the agent's 15. */
  chainRollbackSec?: number | null;
  /** 23.4: оповещения о линках (включены, пока не false) и пороги «недоступен». */
  linkAlerts?: boolean | null;
  linkDownDials?: number | null;
  linkDownProbes?: number | null;
  /** 24.5: failed dials below which a down link may recover (null = a quarter of linkDownDials) and the quiet hold, s (null = 120). */
  linkRecoverDials?: number | null;
  linkRecoverHold?: number | null;
  /** 22.2: the geo sets `geosite:`/`geoip:` mean; null/absent = the built-in ones. */
  geoCategorySource?: { geosite: string; geoip: string } | null;
  /** R3-b - raw custom xray routing rules. */
  subscriptionCustomRoutingRules?: Record<string, unknown>[] | null;
  /** R3 - operator-defined custom domain lists (direct/proxy/block). */
  subscriptionCustomDomainLists?: {
    direct?: string[];
    proxy?: string[];
    block?: string[];
  } | null;
  /** Stage 19: panel-wide "names -> DNS server" rules, added to every preset. */
  subscriptionDnsRules?: DnsRule[] | null;

  // ───── Выдача ─────

  /** Что отдаётся, когда клиент открыл общую ссылку и ничего не выбрал. */
  subscriptionDefaultFormat?: SubscriptionFormat;
  subscriptionLinkShape?: SubscriptionLinkShape;
  /** Слова оператора для состояний, в которых подключиться нельзя. Пусто
   *  означает «взять наш текст», а не «показать пустую строку». */
  subscriptionDeadTexts?: DeadTexts | null;
  /** Хост без схемы. Правится, потому что влияет только на строки, которые
   *  панель ПЕЧАТАЕТ. */
  subscriptionPublicHost?: string | null;
  /** ТОЛЬКО ЧТЕНИЕ. Маршрут регистрируется этим префиксом при старте, поэтому
   *  запись в базу не перенесла бы маршрут: она заставила бы панель
   *  рекламировать адрес, на котором никто не слушает. */
  subscriptionPathPrefix?: string;
  subscriptionPathPrefixSource?: 'env';
  /** ТОЛЬКО ЧТЕНИЕ. Сколько действующих подписок выдано на текущий адрес.
   *  Показывается ДО смены хоста: их ссылки не перепишутся. */
  subscriptionActiveCount?: number;
}

/** Ровно те состояния, для которых оператор может написать свой текст.
 *  `revoked` сюда не входит: отозванная ссылка это другой адрес, а не
 *  состояние подписки, и говорит по ней наш текст. */
export type DeadTextState = 'expired' | 'limited' | 'disabled';

/**
 * Формат, которым подписка отвечает, когда правило по клиенту ни одно не
 * подошло.
 *
 * ⚠ Имя берётся из контракта (`DEFAULT_FORMAT_NAMES`), а не из своего союза.
 * Своя копия здесь держала пять имён из десяти, и пять недостающих оператор не
 * мог выбрать вовсе; а если бы разошлась в другую сторону, сервер молча
 * подменил бы значение на `plain` (`settings.service.ts`), что ещё хуже: экран
 * показывал бы одно, подписка отдавала другое.
 */
export type SubscriptionFormat = DefaultSubscriptionFormat;

/** Одна строка на сервер против строки на каждый его выход. */
export type SubscriptionLinkShape = 'per-node' | 'per-exit';

export type DeadTexts = Partial<Record<DeadTextState, { ru?: string; en?: string }>>;

/** Что вернула проверка адреса выдачи. `ok` с A-137 (371d5d85) это «ответил сам
 *  маршрут подписки» (его 404 по токену, которого ни у кого нет), а не любой
 *  ответ ниже 500. `error` слова сервера при `ok: false`, и когда адрес ответил
 *  не тем (`status` > 0), и когда не ответил вовсе. Читается probeVerdict. */
export interface SubscriptionProbe {
  ok: boolean;
  status: number;
  ms: number;
  tlsExpiresAt: string | null;
  checkedAt: string;
  url: string;
  error?: string;
}

export async function probeSubscriptionAddress(): Promise<SubscriptionProbe> {
  const { data } = await api.post<SubscriptionProbe>('/api/settings/subscription/probe');
  return data;
}

/** Адрес страницы для предпросмотра. Токен случайный, живёт пятнадцать минут и
 *  ведёт на ВЫДУМАННЫЕ данные: ссылка живого подписчика в iframe это его доступ
 *  в истории браузера, в реферере и в логах каждого прокси по дороге. */
export async function getSubscriptionPreviewUrl(
  state?: 'active' | 'expiring' | 'expired' | 'limited' | 'disabled',
  /**
   * Язык, на котором смотрит оператор.
   *
   * Без него предпросмотр всегда строился на языке панели по умолчанию, и
   * человек, правящий русские тексты неактивной подписки при английском
   * умолчании, своей правки в рамке не видел вовсе. Настоящая страница
   * `/sub/:token` параметр принимает давно, предпросмотр научился позже.
   */
  lang?: 'ru' | 'en',
): Promise<{ url: string }> {
  const { data } = await api.get<{ url: string }>('/api/settings/subscription/preview-url', {
    params: { ...(state ? { state } : {}), ...(lang ? { lang } : {}) },
  });
  return data;
}

export interface UpdateSettingsInput {
  brandName?: string;
  subscriptionProfileTitle?: string | null;
  subscriptionUpdateIntervalHours?: number;
  /** How many entries of each profile one subscription carries; 0 = all. */
  subscriptionEntryPoolSize?: number;
  subscriptionSupportUrl?: string | null;
  subscriptionAnnounceTemplate?: string | null;
  subscriptionRoutingPreset?: RoutingPresetId;
  subscriptionDefaultPresetId?: string | null;
  subscriptionTlsFragment?: boolean;
  subscriptionV2raytunRouting?: 'freedom' | 'direct' | null;
  subscriptionWgDns?: string[] | null;
  subscriptionWgDropIpv6?: boolean;
  wgShowUnusedTunnels?: boolean;
  panelTimezone?: string | null;
  chainProbeInterval?: string | null;
  chainProbeTolerance?: number | null;
  chainBackupTolerance?: number | null;
  /** 23.8: seconds a primary must be healthy before the agent returns a group to it; null/absent = 180. */
  linkReturnAfter?: number | null;
  /** 24.3: healthy probes in a row toward the return (1..20); null/absent = the agent's 3. */
  linkReturnProbes?: number | null;
  /** 24.3: cap of the back-off between returns, in probe intervals (1..16); null/absent = the agent's 4. */
  linkReturnBackoffMax?: number | null;
  /** 24.3: seconds the agent waits for a changed chain before the rollback (5..300); null/absent = not sent, the agent's 15. */
  chainRollbackSec?: number | null;
  /** 23.5: consent to the chain restart a change of the three above causes (409 CHAIN_RESTART_REQUIRED). */
  confirmChainRestart?: boolean;
  linkAlerts?: boolean;
  linkDownDials?: number | null;
  linkDownProbes?: number | null;
  linkRecoverDials?: number | null;
  linkRecoverHold?: number | null;
  geoCategorySource?: { geosite: string; geoip: string } | null;
  subscriptionCustomRoutingRules?: Record<string, unknown>[] | null;
  subscriptionCustomDomainLists?: {
    direct?: string[];
    proxy?: string[];
    block?: string[];
  } | null;
  subscriptionDnsRules?: DnsRule[] | null;
  /** Subscription landing-page default language, mirrored from the panel's UI
   *  language (set by the LanguageSwitcher). The /sub page has its own RU/EN
   *  selector that overrides this per visitor. */
  defaultLocale?: 'ru' | 'en';

  // ───── Выдача. Только эти четыре: экран не редактирует ни префикс пути,
  // ни счётчик подписок, и слать их значило бы предлагать серверу принять то,
  // чего человек не менял. ─────

  subscriptionDefaultFormat?: SubscriptionFormat;
  subscriptionLinkShape?: SubscriptionLinkShape;
  subscriptionDeadTexts?: DeadTexts | null;
  subscriptionPublicHost?: string | null;
}

/** Fetch public-flagged settings, no auth required. Used by LoginPage so
 *  the brand title shows correctly before sign-in. */
export async function getPublicSettings(): Promise<PublicSettings> {
  const { data } = await api.get<PublicSettings>('/api/settings/public');
  return data;
}

/** Admin-only, full settings dump. */
export async function getSettings(): Promise<AdminSettings> {
  const { data } = await api.get<AdminSettings>('/api/settings');
  return data;
}

export async function updateSettings(
  input: UpdateSettingsInput,
): Promise<{ ok: boolean; updated: string[] }> {
  const { data } = await api.put<{ ok: boolean; updated: string[] }>(
    '/api/settings',
    input,
  );
  return data;
}

// ───── System / version (ROADMAP D1) ─────

export interface SystemVersion {
  /** Running panel version (backend package.json). */
  current: string;
  /** Latest GitHub release tag, or null when the check couldn't run
   *  (GitHub unreachable, or private repo without GITHUB_TOKEN). */
  latest: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  /** Stargazer count for the topbar chip, null when the check couldn't run. */
  stars: number | null;
  checkedAt: string | null;
}

export async function getSystemVersion(): Promise<SystemVersion> {
  const { data } = await api.get<SystemVersion>('/api/system/version');
  return data;
}
