import { isIP } from 'node:net';
import { DNS_DEFAULT_DOH_PATH, DNS_DEFAULT_PORTS, GEO_SRS_NAME, parseDnsServer, type DnsRule } from '@iceslab/shared';
import type { DeviceRouteRule } from '../routing-presets/routing-presets.builtins.js';
import type { SelfHostedGeo } from '../geo-sets/geo-self-host.js';
import { parseGeoRef, srsFileName } from '../geo-sets/geo-names.js';

/**
 * A-229 part 4: a device routing preset's rules, as each client format writes
 * them. One structure (DeviceRouteRule[]) for the built-in presets
 * (BUILTIN_PRESET_RULES) and the operator's own, so a preset reads the same in
 * xray-json, Clash and sing-box and the built-ins have no second copy.
 *
 * A rule's matchers are alternatives: any one of them matching is a match.
 * xray ANDs the fields of one routing rule, so each kind of matcher (names,
 * addresses, ports) becomes its own xray rule with the same target; Clash has
 * one line per matcher anyway; sing-box ORs the members of one list, so the
 * lists of a kind stay together. First match wins in all three, and splitting
 * a rule into consecutive rules with one target keeps that.
 *
 * Matcher grammar is the one the API admits (routing-presets.rules.ts,
 * matcherKind): geosite:TAG, geoip:TAG, domain:/full:/keyword:/regexp:, a bare
 * hostname, an IP or a CIDR, port:N or port:N-M.
 */

type Kind = 'domain' | 'ip' | 'port';

export function kindOf(m: string): Kind {
  if (m.startsWith('port:')) return 'port';
  if (m.startsWith('geoip:')) return 'ip';
  const bare = m.split('/')[0]!;
  if (isIP(bare) !== 0) return 'ip';
  return 'domain';
}

function byKind(match: readonly string[]): Record<Kind, string[]> {
  const out: Record<Kind, string[]> = { domain: [], ip: [], port: [] };
  for (const m of match) out[kindOf(m)].push(m);
  return out;
}

const port = (m: string): string => m.slice('port:'.length);

// ---------------------------------------------------------------- xray

/** Where a `proxy` rule sends traffic: an outbound tag, a balancer, or nowhere
 *  (no proxy in the config: the rule is left out, the catch-all is direct). */
export type XrayProxyTarget = { outboundTag: string } | { balancerTag: string } | null;

/**
 * A bare hostname as xray must spell it to mean what Clash (DOMAIN-SUFFIX) and
 * sing-box (domain_suffix) mean by it: the domain and its subdomains. xray
 * reads a string with no prefix as a substring ("Same as substring below, but
 * the keyword: prefix can be omitted", Xray-docs-next config/routing.md,
 * RuleObject.domain, read 2026-10-23), so a bare "google.com" there would also
 * catch "notgoogle.com.example". `domain:` is xray's "the target domain or its
 * subdomain".
 */
const XRAY_DOMAIN_PREFIXES = ['geosite:', 'domain:', 'full:', 'keyword:', 'regexp:'];
export function xrayDomain(m: string): string {
  return XRAY_DOMAIN_PREFIXES.some((p) => m.startsWith(p)) ? m : `domain:${m}`;
}

/**
 * xray routing rules. The prefixed names and the addresses are xray's own
 * spelling (geosite:, geoip:, domain:, full:, keyword:, regexp:, CIDR) and pass
 * as written; a bare hostname becomes domain:<name> (xrayDomain); ports join
 * into xray's "a,b-c" string.
 */
export function xrayDeviceRules(rules: readonly DeviceRouteRule[], proxy: XrayProxyTarget): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const r of rules) {
    const target =
      r.action === 'direct' ? { outboundTag: 'direct' } : r.action === 'block' ? { outboundTag: 'block' } : proxy;
    if (!target) continue;
    const k = byKind(r.match);
    if (k.domain.length) out.push({ type: 'field', domain: k.domain.map(xrayDomain), ...target });
    if (k.ip.length) out.push({ type: 'field', ip: k.ip, ...target });
    if (k.port.length) out.push({ type: 'field', port: k.port.map(port).join(','), ...target });
  }
  return out;
}

// ---------------------------------------------------------------- Clash

/**
 * `geoip:private` as explicit ranges with no-resolve: deterministic, with no
 * dependency on what the geo database calls private (the R1c decision, kept).
 */
const CLASH_PRIVATE = [
  'IP-CIDR,10.0.0.0/8',
  'IP-CIDR,172.16.0.0/12',
  'IP-CIDR,192.168.0.0/16',
  'IP-CIDR,127.0.0.0/8',
  'IP-CIDR,169.254.0.0/16',
  'IP-CIDR6,fc00::/7',
  'IP-CIDR6,fe80::/10',
  'IP-CIDR6,::1/128',
];

/** One mihomo rule body (without the target) per matcher, and whether the
 *  line takes `no-resolve` (a literal range does; GEOIP is the resolve-then-
 *  decide fallback and does not). */
function clashMatcher(m: string): { body: string; noResolve: boolean }[] {
  if (m === 'geoip:private') return CLASH_PRIVATE.map((body) => ({ body, noResolve: true }));
  if (m.startsWith('geosite:')) return [{ body: `GEOSITE,${m.slice(8)}`, noResolve: false }];
  if (m.startsWith('geoip:')) return [{ body: `GEOIP,${m.slice(6).toUpperCase()}`, noResolve: false }];
  if (m.startsWith('full:')) return [{ body: `DOMAIN,${m.slice(5)}`, noResolve: false }];
  if (m.startsWith('keyword:')) return [{ body: `DOMAIN-KEYWORD,${m.slice(8)}`, noResolve: false }];
  if (m.startsWith('regexp:')) return [{ body: `DOMAIN-REGEX,${m.slice(7)}`, noResolve: false }];
  if (m.startsWith('domain:')) return [{ body: `DOMAIN-SUFFIX,${m.slice(7)}`, noResolve: false }];
  if (m.startsWith('port:')) return [{ body: `DST-PORT,${port(m)}`, noResolve: false }];
  const [addr, bits] = m.split('/');
  const family = isIP(addr!);
  if (family !== 0) {
    const cidr = `${addr}/${bits ?? (family === 4 ? '32' : '128')}`;
    return [{ body: `${family === 4 ? 'IP-CIDR' : 'IP-CIDR6'},${cidr}`, noResolve: true }];
  }
  return [{ body: `DOMAIN-SUFFIX,${m}`, noResolve: false }];
}

/**
 * One entry of an operator's custom domain list as a mihomo rule body, the same
 * type for a prefix as `clashMatcher` gives a device rule: `full:` DOMAIN,
 * `keyword:` DOMAIN-KEYWORD, `regexp:` DOMAIN-REGEX, `domain:` and no prefix
 * DOMAIN-SUFFIX. Only these four prefixes are read; anything else stays a
 * suffix as it always was. null for a value that would break the line or the
 * YAML under it: whitespace (a line break included) or a comma.
 */
export function clashDomainRuleBody(d: string): string | null {
  if (d === '' || /[\s,]/.test(d)) return null;
  if (/^(domain|full|regexp|keyword):/.test(d)) return clashMatcher(d)[0]!.body;
  return `DOMAIN-SUFFIX,${d}`;
}

/** mihomo `rules:` lines. `proxyGroup` null = no proxy in the config, so a
 *  `proxy` rule is left out (the MATCH line is DIRECT then). */
export function clashDeviceRuleLines(rules: readonly DeviceRouteRule[], proxyGroup: string | null): string[] {
  const out: string[] = [];
  for (const r of rules) {
    const target = r.action === 'direct' ? 'DIRECT' : r.action === 'block' ? 'REJECT' : proxyGroup;
    if (!target) continue;
    for (const m of r.match) {
      for (const { body, noResolve } of clashMatcher(m)) {
        out.push(`  - ${body},${target}${noResolve ? ',no-resolve' : ''}`);
      }
    }
  }
  return out;
}

/** Whether the rules name the geo databases, which mihomo has to fetch. */
export function clashNeedsGeo(rules: readonly DeviceRouteRule[]): boolean {
  return rules.some((r) => r.match.some((m) => (m.startsWith('geosite:') || m.startsWith('geoip:')) && m !== 'geoip:private'));
}

/**
 * Whether mihomo can take its geo databases from the panel (milestone 10.5): both
 * built-in sets are served, and every `geosite:` / `geoip:` tag the rules name is
 * in them. The databases are two files for the whole config, so a tag the panel's
 * set (v2fly's) lacks and the base's (MetaCubeX's) has leaves the base addresses
 * as they are, entirely. `geoip:private` is spelled out as ranges and needs none.
 */
export function clashCanUsePanelGeo(rules: readonly DeviceRouteRule[], geo: SelfHostedGeo | null | undefined): geo is SelfHostedGeo {
  if (!geo?.tags.geosite || !geo.tags.geoip) return false;
  for (const r of rules) {
    for (const m of r.match) {
      if (m === 'geoip:private') continue;
      const kind = m.startsWith('geosite:') ? 'geosite' : m.startsWith('geoip:') ? 'geoip' : null;
      if (!kind) continue;
      const ref = parseGeoRef(m, kind === 'geoip' ? 'ip' : 'domain');
      if (!ref || !geo.tags[kind]!.has(ref.baseTag)) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------- sing-box

/**
 * sing-box 1.12 has no geosite:/geoip: of its own; a geo name is a remote
 * rule-set from the SagerNet repositories, the source the built-in presets
 * have always used, under the name pattern of those repositories.
 */
function singboxRuleSet(m: string, geo?: SelfHostedGeo | null): Record<string, unknown> {
  const kind = m.startsWith('geosite:') ? 'geosite' : 'geoip';
  const tag = `${kind}-${m.slice(kind.length + 1).toLowerCase()}`;
  // Milestone 10.5: the panel's own `.srs` when it can compile and serve this
  // tag; the base's address otherwise. A client does not start with a rule-set
  // it cannot download, so a tag the panel's set lacks is never pointed at it.
  const ref = parseGeoRef(m, kind === 'geoip' ? 'ip' : 'domain');
  // 22.2: a chosen source serves its files as `iceslab-<set>.<tag>.srs`; the built-in one as ever.
  const src = geo?.sources?.[kind];
  const file = src ? srsFileName(src, m.slice(kind.length + 1).toLowerCase()) : `${tag}.srs`;
  if (geo?.srs && ref && geo.tags[kind]?.has(ref.baseTag) && GEO_SRS_NAME.test(file)) {
    return { type: 'remote', tag, format: 'binary', url: `${geo.baseUrl}/${file}` };
  }
  const repo = kind === 'geosite' ? 'sing-geosite' : 'sing-geoip';
  return { type: 'remote', tag, format: 'binary', url: `https://raw.githubusercontent.com/SagerNet/${repo}/rule-set/${tag}.srs` };
}

/**
 * sing-box `route.rules` and the `route.rule_set` they name. Consecutive rules
 * with one action are one group (first match wins, the same target either
 * way), and a group is written as: the private ranges, then its rule-sets,
 * then its inline domains, addresses and ports, each its own rule since
 * sing-box ANDs fields of different kinds within one rule. `proxyOutbound`
 * null = no proxy, a `proxy` group is left out.
 */
export function singboxDeviceRoute(
  rules: readonly DeviceRouteRule[],
  proxyOutbound: string | null,
  selfHosted?: SelfHostedGeo | null,
): { rules: Record<string, unknown>[]; ruleSets: Record<string, unknown>[] } {
  const groups: { action: DeviceRouteRule['action']; match: string[] }[] = [];
  for (const r of rules) {
    const last = groups[groups.length - 1];
    if (last && last.action === r.action) last.match.push(...r.match);
    else groups.push({ action: r.action, match: [...r.match] });
  }

  const out: Record<string, unknown>[] = [];
  const sets = new Map<string, Record<string, unknown>>();
  for (const g of groups) {
    const action =
      g.action === 'block'
        ? { action: 'reject' }
        : g.action === 'direct'
          ? { action: 'route', outbound: 'direct' }
          : proxyOutbound
            ? { action: 'route', outbound: proxyOutbound }
            : null;
    if (!action) continue;
    const geo: string[] = [];
    const inline = { domain: [] as string[], domain_suffix: [] as string[], domain_keyword: [] as string[], domain_regex: [] as string[] };
    const cidr: string[] = [];
    const ports: number[] = [];
    const ranges: string[] = [];
    let isPrivate = false;
    for (const m of g.match) {
      if (m === 'geoip:private') isPrivate = true;
      else if (m.startsWith('geosite:') || m.startsWith('geoip:')) {
        const rs = singboxRuleSet(m, selfHosted);
        sets.set(rs.tag as string, rs);
        if (!geo.includes(rs.tag as string)) geo.push(rs.tag as string);
      } else if (m.startsWith('full:')) inline.domain.push(m.slice(5));
      else if (m.startsWith('keyword:')) inline.domain_keyword.push(m.slice(8));
      else if (m.startsWith('regexp:')) inline.domain_regex.push(m.slice(7));
      else if (m.startsWith('domain:')) inline.domain_suffix.push(m.slice(7));
      else if (m.startsWith('port:')) {
        const [lo, hi] = port(m).split('-');
        if (hi === undefined) ports.push(Number(lo));
        else ranges.push(`${lo}:${hi}`);
      } else if (isIP(m.split('/')[0]!) !== 0) cidr.push(m.includes('/') ? m : `${m}/${isIP(m) === 4 ? 32 : 128}`);
      else inline.domain_suffix.push(m);
    }
    if (isPrivate) out.push({ ip_is_private: true, ...action });
    if (geo.length) out.push({ rule_set: geo, ...action });
    const names = Object.fromEntries(Object.entries(inline).filter(([, v]) => v.length > 0));
    if (Object.keys(names).length) out.push({ ...names, ...action });
    if (cidr.length) out.push({ ip_cidr: cidr, ...action });
    if (ports.length) out.push({ port: ports, ...action });
    if (ranges.length) out.push({ port_range: ranges, ...action });
  }
  return { rules: out, ruleSets: [...sets.values()] };
}

// ---------------------------------------------------------------- DNS rules

/**
 * Milestone 19.6: DNS rules as sing-box 1.12+ writes them: one typed server per
 * distinct `server` string (two rules with one server share it) and, per rule,
 * the `dns.rules` entries that send its names there. `detour` puts a server on
 * the proxy outbound (measured, m19-01: through the tunnel a server needs it);
 * with `proxyOutbound` null there is no proxy and nothing is written. Names go
 * as in singboxDeviceRoute: `geosite:` as the `.srs` rule-set (listed in
 * `ruleSets`, to be declared in `route.rule_set`), `full:` as `domain`, a
 * `domain:` or bare name as `domain_suffix`. Fields of different kinds in one
 * sing-box rule are ANDed, so rule-sets and inline names are separate rules.
 * A rule whose server does not parse is skipped.
 */
export function singboxDnsRules(
  rules: readonly DnsRule[],
  proxyOutbound: string | null,
  selfHosted?: SelfHostedGeo | null,
): { servers: Record<string, unknown>[]; rules: Record<string, unknown>[]; ruleSets: Record<string, unknown>[] } {
  const servers = new Map<string, Record<string, unknown>>();
  const sets = new Map<string, Record<string, unknown>>();
  const out: Record<string, unknown>[] = [];
  if (!proxyOutbound) return { servers: [], rules: out, ruleSets: [] };
  for (const r of rules) {
    const s = parseDnsServer(r.server);
    if (!s) continue;
    const tag =
      `dns-${s.kind}-${s.host}` +
      (s.port !== DNS_DEFAULT_PORTS[s.kind] ? `:${s.port}` : '') +
      (s.kind === 'https' && s.path !== DNS_DEFAULT_DOH_PATH ? s.path : '');
    if (!servers.has(tag)) {
      servers.set(tag, {
        type: s.kind,
        tag,
        server: s.host,
        ...(s.port !== DNS_DEFAULT_PORTS[s.kind] ? { server_port: s.port } : {}),
        ...(s.kind === 'https' && s.path !== DNS_DEFAULT_DOH_PATH ? { path: s.path } : {}),
        detour: proxyOutbound,
      });
    }
    const geo: string[] = [];
    const inline = { domain: [] as string[], domain_suffix: [] as string[] };
    for (const m of r.match) {
      if (m.startsWith('geosite:')) {
        const rs = singboxRuleSet(m, selfHosted);
        sets.set(rs.tag as string, rs);
        if (!geo.includes(rs.tag as string)) geo.push(rs.tag as string);
      } else if (m.startsWith('full:')) inline.domain.push(m.slice(5));
      else if (m.startsWith('domain:')) inline.domain_suffix.push(m.slice(7));
      else if (kindOf(m) === 'domain' && !/^(keyword|regexp|ext[a-z-]*):/.test(m)) inline.domain_suffix.push(m);
    }
    if (geo.length) out.push({ rule_set: geo, server: tag });
    const names = Object.fromEntries(Object.entries(inline).filter(([, v]) => v.length > 0));
    if (Object.keys(names).length) out.push({ ...names, server: tag });
  }
  return { servers: [...servers.values()], rules: out, ruleSets: [...sets.values()] };
}


/**
 * Stage 19.2: the DNS rules in force for a subscription. An own preset's
 * `dnsRules` come first, then the panel-wide ones; a built-in preset has none
 * of its own, so it gets the panel-wide ones. The formats take the first rule
 * that matches a name, so a preset's rule beats a panel-wide rule for the same
 * name. How a rule meets the built-in regional DNS server is the formats' to
 * decide (19.4-19.6); this is only the order.
 */
export function effectiveDnsRules(
  preset: { kind: 'builtin' } | { kind: 'custom'; dnsRules: readonly DnsRule[] },
  panelRules: readonly DnsRule[],
): DnsRule[] {
  return [...(preset.kind === 'custom' ? preset.dnsRules : []), ...panelRules];
}

/** What a list of DNS rules becomes in an xray `dns` section (stage 19.4). */
export interface XrayDnsRules {
  /** One `dns.servers` object per rule xray can run: address, domains, `skipFallback`. */
  servers: Record<string, unknown>[];
  /** Where those servers sit, so the routing can fix their way out: an IP, or a host name (a DoH server given by name). Distinct, in order. */
  pins: { ips: string[]; hosts: string[] };
  /** The rules left out: xray has no such server kind (DoT; m19-01: `tls://` is taken for a host name and never answers). */
  skipped: DnsRule[];
}

const bracket = (host: string): string => (host.includes(':') ? `[${host}]` : host);

/**
 * DNS rules as xray `dns.servers` entries, in the rules' order (xray takes the
 * first server whose `domains` match, so the order is the precedence). The
 * server string by kind, as measured on xray 26.3.27 (m19-01): an IP is the
 * plain `address`, TCP `tcp://IP[:port]`, DoH `https://HOST[:port]/path`; a DoT
 * rule is skipped and returned in `skipped`. Names go through the translation
 * the routing rules use (a bare name is `domain:NAME`); `skipFallback` keeps
 * the names off the default server, so a server that does not answer leaves
 * them unresolved rather than asked elsewhere (decision of 19.2).
 */
export function xrayDnsRules(rules: readonly DnsRule[]): XrayDnsRules {
  const servers: Record<string, unknown>[] = [];
  const ips = new Set<string>();
  const hosts = new Set<string>();
  const skipped: DnsRule[] = [];
  for (const r of rules) {
    const s = parseDnsServer(r.server);
    if (!s || s.kind === 'tls') {
      skipped.push(r);
      continue;
    }
    let address: string;
    if (s.kind === 'udp') address = s.host;
    else if (s.kind === 'tcp') address = `tcp://${bracket(s.host)}${s.port === 53 ? '' : `:${s.port}`}`;
    else address = `https://${bracket(s.host)}${s.port === 443 ? '' : `:${s.port}`}${s.path}`;
    servers.push({ address, domains: r.match.map(xrayDomain), skipFallback: true });
    (isIP(s.host) !== 0 ? ips : hosts).add(s.host);
  }
  return { servers, pins: { ips: [...ips], hosts: [...hosts] }, skipped };
}

/**
 * The routing rules that send the DNS servers' own queries where `target` says
 * (the proxy, for a server only the node reaches): the first rules of a
 * document with DNS rules. Without them the query of xray's own resolver to a
 * server on port 53 meets the "port 53 -> dns" rule and is never answered
 * (m19-01, check 8), and for tcp/DoH the way out is the one thing that picks
 * "through the tunnel" or "direct". An IP by address, a name by `full:`.
 */
export function xrayDnsPinRules(pins: XrayDnsRules['pins'], target: Exclude<XrayProxyTarget, null>): Record<string, unknown>[] {
  return [
    ...(pins.ips.length ? [{ type: 'field', ip: pins.ips, ...target }] : []),
    ...(pins.hosts.length ? [{ type: 'field', domain: pins.hosts.map((h) => `full:${h}`), ...target }] : []),
  ];
}

/**
 * Stage 19.5: a DNS rule's name as mihomo's `nameserver-policy` key. geosite:TAG
 * stays; `domain:NAME` and a bare name are the name and its subdomains (`+.NAME`);
 * `full:NAME` is the exact name. null for what a policy key cannot carry
 * (the API refuses those, isDnsMatchName).
 */
export function mihomoPolicyName(m: string): string | null {
  if (m.startsWith('geosite:')) return m.length > 'geosite:'.length ? m : null;
  if (m.startsWith('full:')) return m.length > 'full:'.length ? m.slice('full:'.length) : null;
  const name = m.startsWith('domain:') ? m.slice('domain:'.length) : m;
  if (name === '' || /^[a-z]+:/.test(name)) return null;
  return `+.${name}`;
}

/** The group suffix is written only for names of ASCII letters, digits, `-`
 *  and `_` (spec default for 19.5: how mihomo takes a space or an emoji after
 *  `#` is not measured, m19-01, MANUAL-CHECKS 19.1). */
const PLAIN_GROUP = /^[A-Za-z0-9_-]+$/;

/**
 * A DNS rule's server as mihomo spells it: an IP bare, `tcp://`, `tls://`,
 * `https://` (the default port left out), then `#GROUP` when the group name is
 * plain, so the query goes out through that group. An IPv6 is bracketed. null
 * when `server` is not one of the four kinds.
 */
export function mihomoPolicyServer(server: string, group: string | null): string | null {
  const s = parseDnsServer(server);
  if (!s) return null;
  const host = s.host.includes(':') ? `[${s.host}]` : s.host;
  const port = (def: number) => (s.port === def ? '' : `:${s.port}`);
  const base =
    s.kind === 'udp'
      ? host
      : s.kind === 'tcp'
        ? `tcp://${host}${port(53)}`
        : s.kind === 'tls'
          ? `tls://${host}${port(853)}`
          : `https://${host}${port(443)}${s.path}`;
  return group !== null && PLAIN_GROUP.test(group) ? `${base}#${group}` : base;
}

/**
 * Stage 19.5: the rules as `nameserver-policy` entries, [key, value] in rule
 * order. A name met twice keeps its first server (the first rule wins, as in
 * effectiveDnsRules). No group means no entries: without a group the node
 * names do not stand in the file, and a rule that cannot name the way out is
 * not written.
 */
export function mihomoNameserverPolicy(
  rules: readonly DnsRule[],
  group: string | null,
): [string, string][] {
  if (group === null) return [];
  const out = new Map<string, string>();
  for (const r of rules) {
    const value = mihomoPolicyServer(r.server, group);
    if (value === null) continue;
    for (const m of r.match) {
      const key = mihomoPolicyName(m);
      if (key !== null && !out.has(key)) out.set(key, value);
    }
  }
  return [...out];
}
