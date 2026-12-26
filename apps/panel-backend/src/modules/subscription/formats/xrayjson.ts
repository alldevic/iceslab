import { transportServed, type DnsRule, type RoutingPresetId } from '@iceslab/shared';
import { emitsVisionFlow, isPlainXray, type SubscriptionEndpoint } from '../subscription.formats.js';
import { endpointTag, makeTagger } from '../endpoint-identity.js';
import { ADS_GEOSITE, BUILTIN_PRESET_RULES, splitGeoTags, type DeviceRouteRule } from '../../routing-presets/routing-presets.builtins.js';
import type { PresetGeoInline } from '../../geo-sets/geo-preset-inline.js';
import { xrayDeviceRules, xrayDnsPinRules, xrayDnsRules, type XrayProxyTarget } from '../subscription.device-rules.js';
import { exitsHaveIpv6, xrayQueryStrategy } from '../subscription.address-family.js';
import {
  asArray,
  asObject,
  defaultFrame,
  dnsMergeable,
  insertAfter,
  openFrame,
  type Frame,
  type XrayOutboundsForm,
} from '../subscription.frames.js';

/** An xray endpoint this format writes. The socks/http doors always; the rest
 *  as the shared table says (A-224), the same question the other formats ask,
 *  so a cell narrowed there is obeyed here too. */
function carriedXray(e: SubscriptionEndpoint): boolean {
  return e.protocol === 'xray' && (isPlainXray(e) || transportServed('xrayjson', e));
}

/**
 * Xray-core client JSON subscription formatter.
 *
 * Targets v2rayN, NekoRay/NekoBox in Xray mode, and any client that imports
 * "Xray JSON" subscription URLs (i.e. apps that run xray-core under the hood).
 *
 * Scope: VLESS+REALITY+Vision endpoints only. Hysteria2 is reachable from
 * Xray (via the `hysteria2` outbound) but most Xray-native clients still
 * default to vmess/vless, users who want Hysteria pick the Sing-box format
 * or the plain hysteria2:// URI directly. Keeping this format VLESS-only
 * dodges the cross-protocol matrix and avoids subtle xray-version-coupled
 * outbound shape drift.
 *
 * Output shape:
 *   - `log`: warning-level
 *   - `inbounds`: a single SOCKS5 inbound on 127.0.0.1:10808 (UDP enabled)
 *     so local apps can dial through the tunnel
 *   - `outbounds`: one vless+REALITY entry per endpoint, plus `freedom`
 *     (`direct`) and `blackhole` (`block`) for routing rules
 *   - `routing`: catch-all → first proxy. The client UI lets the user pick
 *     a different outbound by tag.
 */
/**
 * Slice 29 follow-up: Xray `observatory + balancer` for auto-failover.
 * When `bundle === 'balancer'`, we emit an `observatory` block that periodically
 * probes every proxy outbound, and route through a balancer-tagged tag that
 * picks the lowest-latency one. Default ('flat') keeps the legacy "first
 * outbound wins" routing rule for back-compat.
 */
/**
 * TLS-fragment - when `tlsFragment` is on we emit a `freedom` outbound carrying
 * a `fragment` object and dial every proxy outbound THROUGH it via
 * `streamSettings.sockopt.dialerProxy`. This splits the client's outgoing
 * ClientHello so SNI-based DPI (RU TSPU / RKN) cannot cleanly match the
 * handshake. Defaults mirror the upstream-verified shape:
 * packets="tlshello" (fragments the TLS handshake), length="100-200",
 * interval="10-20". The fragment outbound's tag MUST exactly equal the
 * dialerProxy value; we pick a tag that cannot collide with any proxy/direct/
 * block tag. When off, the output stays byte-identical to pre-fragment builds.
 */
/**
 * Routing Templates (R1a + H2) - a split `routingPreset` prepends split-routing
 * rules ahead of the catch-all: ads/malware -> block, region domains + region/
 * private IPs -> direct, everything else falls through to the tunnel.
 *   - `ru-split`: RU domains (geosite:category-ru + category-gov-ru) + geoip:ru.
 *   - `cn-split`: China domains (geosite:cn) + geoip:cn (single comprehensive
 *     category, so one domain rule not two), clean DNS via AliDNS 223.5.5.5.
 * Uses the geosite:/geoip: databases that ship inside every xray client
 * install, so no extra files are needed. `domainStrategy` switches to
 * IPOnDemand so the preset's geoip:ru / geoip:cn rule can fire at all (see
 * fillXrayFrame for why IPIfNonMatch is dead here). Default 'proxy-all' keeps the output byte-identical to pre-R1
 * builds.
 */
export interface XrayJsonBuildOpts {
  bundle?: 'flat' | 'balancer';
  probeUrl?: string;
  probeIntervalSec?: number;
  routingPreset?: RoutingPresetId;
  /**
   * A-229: an own preset's rules. When set they replace the built-in
   * preset's, and no split DNS is written (see splitDnsFor).
   */
  ownPresetRules?: readonly DeviceRouteRule[];
  /** Stage 19: the DNS rules in force (the preset's own, then the panel-wide),
   *  written as `dns.servers` entries ahead of the default server (see dnsPlanFor). */
  dnsRules?: readonly DnsRule[];
  /**
   * Milestone 12.5: the region's matchers of a built-in split preset, written
   * into the rules and into the regional DNS server's `domains` instead of
   * geosite:/geoip: names, with the ad rule left out (see inlineSplitRules).
   * Only for the built-in split presets of the single and array documents: an
   * own preset, `proxy-all` and the router form (`forRouter`) ignore it, and so
   * does a document the data does not cover. Absent = name the categories =
   * byte-identical output.
   */
  presetGeoInline?: PresetGeoInline;
  /** A-236: the operator template to fill (an xray-json frame for the single
   *  config, an xray-json-array one for the array); absent = the Default. */
  frame?: Frame;
  /**
   * XKeen / router target (`?format=xkeen`). XKeen runs xray-core on a Keenetic
   * router via a confdir split (01_log / 02_dns / 03_inbounds / 04_outbounds /
   * 05_routing ...). The router supplies its own log + transparent inbound, so
   * we omit `log` and `inbounds` and emit only outbounds + routing (+ split-DNS
   * when ru-split). The result is a drop-in for the router's 04_outbounds +
   * 05_routing (+ 02_dns) files. All the REALITY/transport/balancer logic is
   * shared with the desktop xrayjson format.
   */
  forRouter?: boolean;
  /**
   * R3-b - raw custom xray routing rules (operator-authored), prepended ahead
   * of the preset rules + catch-all so they take precedence. Each entry is a
   * literal xray routing-rule object referencing the tags this builder emits
   * (`direct`, `block`, or a proxy tag). Empty/undefined = none.
   */
  customRules?: Record<string, unknown>[];
  /**
   * R3 - operator-defined custom domain lists (direct/proxy/block). Each
   * non-empty bucket becomes one field rule (domain array -> outboundTag),
   * slotted between the raw `customRules` and the preset rules. block wins over
   * direct/proxy on an overlapping domain (block rule is emitted first).
   * Empty/undefined = none = byte-identical output.
   */
  customDomainLists?: { direct: string[]; proxy: string[]; block: string[] };
  /**
   * TLS-fragment - when true, append a `freedom` outbound carrying a `fragment`
   * object and set `sockopt.dialerProxy` on every proxy outbound so the
   * ClientHello is split before it leaves the client. Default false keeps the
   * output byte-identical. Xray JSON only (the technique is Xray-native).
   */
  tlsFragment?: boolean;
  /**
   * How a proxy outbound names its server (see serverSettings), from
   * `?outbounds=`: it wins over the frame's `iceslab.outbounds`. Absent in both
   * = nested = byte-identical output.
   */
  outbounds?: XrayOutboundsForm;
  /**
   * Name for the single-config document as ONE entry. Clients that import a
   * whole xray config (v2rayNG, FoXray) take the row label from here; without
   * it the buyer sees a nameless row showing an IP and a port.
   *
   * Written as the first key, unless the operator's frame already carries its
   * own `remarks` (the operator's template wins). Undefined = omit the key =
   * byte-identical output. The router form (`forRouter`) never gets it: XKeen
   * consumes the document as confdir fragments, where a stray top-level key is
   * noise rather than a name. The array form names each element itself.
   */
  remarks?: string;
}

// TLS-fragment defaults (upstream-verified). `tlshello` fragments the TLS
// handshake itself, which is what beats SNI-DPI.
const TLS_FRAGMENT_SETTINGS: Record<string, string> = {
  packets: 'tlshello',
  length: '100-200',
  interval: '10-20',
};

/**
 * Split DNS (R2). RU domains resolve via Yandex DNS (77.88.8.8) so RU CDNs
 * return geo-correct answers; `skipFallback` keeps those queries off the
 * general resolver. Everything else asks 1.1.1.1 over DoH. Xray's built-in DNS obeys
 * the routing table above, so the 77.88.8.8 query itself rides direct
 * (matches geoip:ru) while 1.1.1.1 rides the tunnel - no plaintext foreign
 * DNS on the RU wire. The regional server is a plain IP (reached direct; a DoH
 * hostname would need resolving first). The fallback is DoH by IP literal, so
 * there is no bootstrap to dodge and the tunnel-side resolver does not depend
 * on the client relaying plain UDP over its outbound (a core that does not
 * answers every name `record not found` while TCP keeps working).
 *
 * `queryStrategy` is not here: splitDnsFor adds it from the one calculation of
 * whether the exits have IPv6 (subscription.address-family.ts).
 */
const RU_SPLIT_DNS: Record<string, unknown> = {
  servers: [
    {
      address: '77.88.8.8',
      domains: ['geosite:category-ru', 'geosite:category-gov-ru'],
      skipFallback: true,
    },
    'https://1.1.1.1/dns-query',
  ],
};

/**
 * Split DNS (H2). China domains resolve via AliDNS (223.5.5.5) so CN CDNs
 * return geo-correct answers; `skipFallback` keeps those queries off the
 * general resolver. Everything else asks 1.1.1.1 over DoH. Xray's built-in DNS obeys
 * the routing table above, so the 223.5.5.5 query itself rides direct
 * (matches geoip:cn) while 1.1.1.1 rides the tunnel - no plaintext foreign
 * DNS on the CN wire. Same shape and rationale as RU_SPLIT_DNS: a plain-IP
 * regional server, a DoH-by-IP fallback, `queryStrategy` added by splitDnsFor.
 */
const CN_SPLIT_DNS: Record<string, unknown> = {
  servers: [
    {
      address: '223.5.5.5',
      domains: ['geosite:cn'],
      skipFallback: true,
    },
    'https://1.1.1.1/dns-query',
  ],
};

// Preset selectors, shared by the single-config builder and the array (T2) so
// both pick the same rules / DNS from one place.
//
// A-229: the rules are the preset's DeviceRouteRule list, the built-ins'
// (BUILTIN_PRESET_RULES) or an own preset's, rendered by subscription.device-rules.ts; the
// built-in rule arrays that lived here rendered byte for byte the same and are
// gone. The split DNS stays per built-in: it names the resolver of the country
// whose domains go direct, and an own preset says nothing about a country, so
// it gets none (the client's resolver, as under proxy-all).
function presetRules(opts: XrayJsonBuildOpts): readonly DeviceRouteRule[] {
  const inline = inlineFor(opts);
  if (inline) return inlineSplitRules(BUILTIN_PRESET_RULES[opts.routingPreset!], inline);
  return opts.ownPresetRules ?? BUILTIN_PRESET_RULES[opts.routingPreset ?? 'proxy-all'];
}

/**
 * `geoip:private` written out: xray reads it from geoip.dat like any category,
 * and a client whose file lacks it fails the document (`code not found in
 * geoip.dat: PRIVATE`), which is the trimming the inlining is for. IPv4 only,
 * as the lists are.
 */
const PRIVATE_CIDRS: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '255.255.255.255/32',
];

/** The embedded data when this document is to carry it: a split preset, not the router form, every category of the preset covered. */
function inlineFor(opts: XrayJsonBuildOpts): PresetGeoInline | null {
  const inline = opts.presetGeoInline;
  if (!inline || opts.ownPresetRules || opts.forRouter) return null;
  const preset = opts.routingPreset ?? 'proxy-all';
  const want = splitGeoTags(preset);
  if (want.geosite.length === 0) return null;
  if (!want.geosite.every((t) => inline.domains[t]?.length) || !want.geoip.every((t) => inline.cidrs[t]?.length)) return null;
  return inline;
}

/**
 * The preset's rules with the geo names replaced by what they hold. The ad rule
 * goes: 148 872 entries are 4.2 MB a document, and a blocked request has no
 * source address to protect; with the matchers embedded ads are not blocked in
 * the document until the operator sets a node policy. The regional IP rule
 * stays, because the source address is what it protects (banks and state
 * services must see the buyer's own address).
 */
function inlineSplitRules(rules: readonly DeviceRouteRule[], inline: PresetGeoInline): DeviceRouteRule[] {
  const out: DeviceRouteRule[] = [];
  for (const r of rules) {
    const match = new Set<string>();
    for (const m of r.match) {
      if (m === ADS_GEOSITE) continue;
      const list = m === 'geoip:private'
        ? PRIVATE_CIDRS
        : m.startsWith('geosite:')
          ? inline.domains[m.slice(8)]
          : m.startsWith('geoip:')
            ? inline.cidrs[m.slice(6)]
            : [m];
      for (const x of list ?? []) match.add(x);
    }
    if (match.size > 0) out.push({ ...r, match: [...match] });
  }
  return out;
}
function splitDnsFor(
  opts: XrayJsonBuildOpts,
  endpoints: readonly SubscriptionEndpoint[],
): Record<string, unknown> | null {
  if (opts.ownPresetRules) return null;
  const preset = opts.routingPreset ?? 'proxy-all';
  const dns = preset === 'ru-split' ? RU_SPLIT_DNS : preset === 'cn-split' ? CN_SPLIT_DNS : null;
  if (!dns) return null;
  const inline = inlineFor(opts);
  // The regional resolver is scoped by the same categories and fails on a
  // missing one the same way, so it gets the same lists.
  const domains = inline ? [...new Set(splitGeoTags(preset).geosite.flatMap((t) => inline.domains[t]!))] : null;
  const servers = domains
    ? (dns.servers as unknown[]).map((srv) => (srv && typeof srv === 'object' && 'domains' in srv ? { ...srv, domains } : srv))
    : dns.servers;
  return { queryStrategy: xrayQueryStrategy(exitsHaveIpv6(endpoints)), ...dns, servers };
}

/** The outbound of protocol `dns` the "port 53" rule leads to. */
const DNS_OUT_TAG = 'dns-out';
/** The server the names no rule claims go to: the one 12.2 gave the built-in presets. */
const DNS_DEFAULT_SERVER = 'https://1.1.1.1/dns-query';

/** What the operator's DNS rules add to a document (stage 19.4). */
interface XrayDnsPlan {
  /** The rules' servers alone, what a template's own `dns` takes under `iceslab: { dns: merge }` (19.8). */
  servers: Record<string, unknown>[];
  /** The whole `dns` section: the rules' servers, then the regional and default ones. */
  dns: Record<string, unknown>;
  /** The routing rules that go first: the servers' own way out, then port 53 -> the dns outbound. */
  lead: Record<string, unknown>[];
  /** Whether the dns outbound is wanted (not in the router form: the router's own DNS answers, decision 6). */
  outbound: boolean;
}

/**
 * The operator's DNS rules as a `dns` section with what must go with it, or
 * null when there is nothing to write: no rules, every rule of a kind xray does
 * not run (DoT; skipped, no warning in the response), or no proxy to send the
 * servers' queries through. The rules' servers come first, so for a name a
 * built-in region also claims the operator's rule answers (decision 3); the
 * regional and fallback servers (or, for an own preset and proxy-all, the 12.2
 * default) follow. Added to the document only when the frame has no `dns` of
 * its own (fillXrayFrame). Measured in m19-01: without the dns outbound and the
 * port 53 rule the section does not answer the apps; without the pin the
 * server's own query is caught by the port 53 rule.
 */
function dnsPlanFor(
  opts: XrayJsonBuildOpts,
  endpoints: readonly SubscriptionEndpoint[],
  regional: Record<string, unknown> | null,
  target: XrayProxyTarget,
): XrayDnsPlan | null {
  if (!target || !opts.dnsRules?.length) return null;
  const { servers, pins } = xrayDnsRules(opts.dnsRules);
  if (servers.length === 0) return null;
  const dns = regional
    ? { ...regional, servers: [...servers, ...(regional.servers as unknown[])] }
    : { queryStrategy: xrayQueryStrategy(exitsHaveIpv6(endpoints)), servers: [...servers, DNS_DEFAULT_SERVER] };
  const outbound = !opts.forRouter;
  return {
    servers,
    dns,
    lead: [...xrayDnsPinRules(pins, target), ...(outbound ? [{ type: 'field', port: '53', outboundTag: DNS_OUT_TAG }] : [])],
    outbound,
  };
}

/**
 * The `settings` of a proxy outbound: the server and the one account on it.
 * Xray 26.12.22 refuses the nested lists (`vnext` / `servers`) and cores before
 * 25.9.11 do not read the flat keys, so both forms are written and the caller
 * picks by client. In the nested form vmess, vless and socks/http put the
 * account under `users`; trojan puts its password on the server itself.
 */
function serverSettings(
  form: XrayOutboundsForm,
  e: SubscriptionEndpoint,
  list: 'vnext' | 'servers',
  account: Record<string, unknown>,
  users = true,
): Record<string, unknown> {
  const server = { address: e.host, port: e.port };
  if (form === 'flat') return { ...server, ...account };
  return { [list]: [{ ...server, ...(users ? { users: [account] } : account) }] };
}

/**
 * Build one xray proxy outbound from an endpoint. Extracted from buildXrayJson
 * (T1) so the single-config builder and buildXrayJsonArray emit byte-identical
 * outbounds from one place. The caller owns the proxyTags bookkeeping; the tag
 * is also on the returned object as `.tag`.
 */
function buildProxyOutbound(
  e: SubscriptionEndpoint,
  tlsFragment: boolean,
  fragmentTag: string,
  tag: string,
  form: XrayOutboundsForm,
): Record<string, unknown> {
  if (e.protocol !== 'xray') throw new Error('unreachable'); // narrowing
  // The Telegram doors: xray `socks` / `http` outbound with one user
  // (Xray-core infra/conf/socks.go:66-70, one member only). No TLS, no
  // transport, and no TLS fragment: there is no ClientHello to split.
  if (isPlainXray(e)) {
    return {
      tag,
      protocol: e.subprotocol,
      settings: serverSettings(form, e, 'servers', { user: e.username, pass: e.password }),
    };
  }
  const sub = e.subprotocol ?? 'vless';
  const network = e.network ?? 'raw';
  // securityLayer: 'default' = REALITY, else 'tls' (own cert) / 'none' (plain).
  const sec = e.securityLayer ?? 'default';
  const security = sec === 'default' ? 'reality' : sec;

  // settings block by subprotocol.
  let settings: Record<string, unknown>;
  if (sub === 'trojan') {
    settings = serverSettings(form, e, 'servers', { password: e.uuid }, false);
  } else if (sub === 'vmess') {
    settings = serverSettings(form, e, 'vnext', { id: e.uuid, security: 'auto', alterId: 0 });
  } else {
    // Vision flow: one rule for every format, see emitsVisionFlow.
    settings = serverSettings(form, e, 'vnext', { id: e.uuid, encryption: 'none', ...(emitsVisionFlow(e) ? { flow: e.flow } : {}) });
  }

  const streamSettings: Record<string, unknown> = { network, security };
  if (security === 'reality') {
    streamSettings.realitySettings = {
      publicKey: e.publicKey,
      shortId: e.shortId,
      serverName: e.sni,
      fingerprint: e.fingerprint,
      show: false,
      spiderX: '',
    };
  } else if (security === 'tls') {
    streamSettings.tlsSettings = {
      serverName: e.sni,
      fingerprint: e.fingerprint,
      ...(e.alpn && e.alpn.length > 0 ? { alpn: e.alpn } : {}),
      ...(e.allowInsecure ? { allowInsecure: true } : {}),
    };
  }
  // transport-specific settings.
  if (network === 'ws') {
    streamSettings.wsSettings = {
      ...(e.path ? { path: e.path } : {}),
      ...(e.hostHeader ? { headers: { Host: e.hostHeader } } : {}),
    };
  } else if (network === 'httpupgrade') {
    streamSettings.httpupgradeSettings = {
      ...(e.path ? { path: e.path } : {}),
      ...(e.hostHeader ? { host: e.hostHeader } : {}),
    };
  } else if (network === 'xhttp') {
    streamSettings.xhttpSettings = {
      ...(e.path ? { path: e.path } : {}),
      ...(e.hostHeader ? { host: e.hostHeader } : {}),
      // The node's mode (A-133): it was 'auto' whatever the profile said, and
      // a client on auto against a server in another mode does not connect.
      mode: e.xhttpMode ?? 'auto',
    };
  } else if (network === 'grpc') {
    streamSettings.grpcSettings = { serviceName: e.serviceName ?? '' };
  } else if (network === 'kcp') {
    streamSettings.kcpSettings = { header: { type: 'none' } };
  }

  // TLS-fragment - dial this proxy THROUGH the fragment freedom outbound.
  // Merge into any existing sockopt so we never clobber other fields.
  if (tlsFragment) {
    const existingSockopt =
      (streamSettings.sockopt as Record<string, unknown> | undefined) ?? {};
    streamSettings.sockopt = { ...existingSockopt, dialerProxy: fragmentTag };
  }

  return {
    tag,
    protocol: sub === 'trojan' ? 'trojan' : sub === 'vmess' ? 'vmess' : 'vless',
    settings,
    streamSettings,
  };
}

/**
 * Build a hysteria2 outbound for the array format, in xray-core's client shape
 * (protocol "hysteria", settings.version 2 + address/port,
 * streamSettings.network "hysteria" + hysteriaSettings).
 *
 * Measured against a live sing-box hysteria2 inbound (self-signed, Salamander,
 * Brutal) with xray 26.3.27, one fault removed at a time, a sing-box client on
 * the same machine as the control. Three things each kept it from connecting,
 * each looking like a different outage:
 *   1. No obfuscation: the server drops every packet unread, the client sees a
 *      QUIC idle timeout. Salamander lives in `finalmask.udp` in this core.
 *   2. A certificate nothing says to trust: `allowInsecure` is removed from
 *      this core (a config carrying it does not load), so a self-signed leaf is
 *      pinned (tlsPin, E30a) or the endpoint is left out (hysteriaUsableInXray).
 *   3. `up`/`down` in hysteriaSettings are the deprecated slot: the core warns
 *      and advertises `Hysteria-CC-RX: 0`, which a server with its own
 *      bandwidth answers with its masquerade page, read by the client as
 *      `auth failed`. Both are sent: `finalmask.quicParams` for cores that
 *      moved, the old pair for cores that have not.
 */
function buildHysteriaOutbound(e: SubscriptionEndpoint, tag: string): Record<string, unknown> {
  if (e.protocol !== 'hysteria') throw new Error('unreachable'); // narrowing
  const hysteriaSettings: Record<string, unknown> = { version: 2, auth: e.password };
  // Brutal CC bandwidth, unit-suffixed ("100mbps"), in the deprecated slot for
  // cores that still read it; quicParams below for the ones that moved.
  if (typeof e.upMbps === 'number') hysteriaSettings.up = `${e.upMbps}mbps`;
  if (typeof e.downMbps === 'number') hysteriaSettings.down = `${e.downMbps}mbps`;
  const finalmask: Record<string, unknown> = {};
  if (e.obfsPassword) {
    finalmask.udp = [{ type: 'salamander', settings: { password: e.obfsPassword } }];
  }
  if (typeof e.upMbps === 'number' || typeof e.downMbps === 'number') {
    finalmask.quicParams = {
      congestion: 'brutal',
      ...(typeof e.upMbps === 'number' ? { brutalUp: `${e.upMbps}mbps` } : {}),
      ...(typeof e.downMbps === 'number' ? { brutalDown: `${e.downMbps}mbps` } : {}),
    };
  }
  // E30a: the panel's self-signed certificate on a node addressed by IP,
  // pinned by xray's `pinnedPeerCertSha256` (sha256 of the DER, hex). xray
  // treats the pinned certificate as the anchor AND checks serverName against
  // it ("against pinned CA and serverName", XTLS/Xray-core#5655), so the name
  // is the one in its SAN. Verified live against xray 26.3.27 in
  // hysteria-pin.live.test.ts.
  const tlsSettings = e.tlsPin
    ? { serverName: e.tlsPin.serverName, pinnedPeerCertSha256: e.tlsPin.certSha256 }
    : { serverName: e.host };
  return {
    tag,
    protocol: 'hysteria',
    settings: { version: 2, address: e.host, port: e.port },
    streamSettings: {
      network: 'hysteria',
      security: 'tls',
      tlsSettings,
      hysteriaSettings,
      ...(Object.keys(finalmask).length > 0 ? { finalmask } : {}),
    },
  };
}

/**
 * Whether xray-core can connect to this hysteria endpoint at all. A sing-box
 * hysteria2 inbound serves the node's self-signed certificate, and with no pin
 * for it (tlsPin is the native daemon's) xray cannot trust it: `allowInsecure`
 * no longer exists in this core. Such an endpoint is left out of the format,
 * not handed out as a server that never connects.
 */
export function hysteriaUsableInXray(e: SubscriptionEndpoint): boolean {
  if (e.protocol !== 'hysteria') return false;
  return !(e.engine === 'singbox' && !e.tlsPin);
}

export function buildXrayJson(
  endpoints: SubscriptionEndpoint[],
  opts: XrayJsonBuildOpts = {},
): string {
  const xrayEps = endpoints.filter(carriedXray);
  const proxyTags: string[] = [];
  const bundle = opts.bundle ?? 'flat';
  // Routing preset (R1a + H2 + A-229). The preset's rules and split DNS;
  // proxy-all has neither, so the output stays byte-identical to pre-R1 builds.
  const deviceRules = presetRules(opts);
  const splitDns = splitDnsFor(opts, endpoints);

  // TLS-fragment - the fragment outbound's tag must not collide with any proxy,
  // `direct`, or `block` tag, and must exactly equal the dialerProxy value we
  // stamp onto each proxy outbound. Prefer "fragment"; fall back to
  // "tls-fragment" if some emitted outbound already owns the "fragment" tag.
  // Unreachable now that proxy tags are `proxy-<id>` rather than a node name an
  // operator picks, and kept exactly for that reason: the guarantee should not
  // rest on the current tag scheme.
  const tlsFragment = opts.tlsFragment === true && xrayEps.length > 0;
  // This is the one config where N proxies share a namespace, so it is the one
  // place a duplicate tag can break the whole file. The tagger settles that
  // before anything is built; identical ids mean two endpoints that are the same
  // endpoint, which is a caller's mistake and not something to silently merge.
  const tagOf = makeTagger();
  const xrayTags = xrayEps.map((e) => tagOf(e, endpointTag(e)));
  const reservedTags = new Set<string>(['direct', 'block', ...xrayTags]);
  const fragmentTag = reservedTags.has('fragment') ? 'tls-fragment' : 'fragment';

  // A-236 step 3: all of it goes into the frame, the operator's xray-json
  // template or the Default (templates.defaults.ts: log, the client SOCKS
  // inbound, direct and block).
  const { cfg, routing, dnsMerge, outbounds } = openFrame(opts.frame ?? defaultFrame('xray-json'));
  const form = opts.outbounds ?? outbounds ?? 'nested';

  // T1: per-endpoint outbound now built by the shared buildProxyOutbound. The
  // caller owns the tag, so the rules below and the outbound they point at can
  // only ever be given the same string.
  const proxyOutbounds = xrayEps.map((e, i) => {
    proxyTags.push(xrayTags[i]!);
    return buildProxyOutbound(e, tlsFragment, fragmentTag, xrayTags[i]!, form);
  });

  // Slice 29 follow-up: when balancer is on AND we have ≥2 proxies, wrap
  // the proxy tags in an `observatory` probe + `balancer` selector. With
  // <2 proxies it's pointless (and the balancer block would still work but
  // probe one outbound, wasting bandwidth) so we fall through to flat mode.
  const balancerActive = bundle === 'balancer' && proxyTags.length >= 2;
  const observatory = balancerActive
    ? {
        subjectSelector: proxyTags,
        probeURL: opts.probeUrl ?? 'https://www.gstatic.com/generate_204',
        probeInterval: `${opts.probeIntervalSec ?? 300}s`,
      }
    : undefined;
  const balancers = balancerActive
    ? [{ tag: 'balancer-auto', selector: proxyTags, strategy: { type: 'leastPing' } }]
    : undefined;

  // R3 - operator custom domain lists -> one field rule per non-empty bucket.
  // Order block -> direct -> proxy so a block listing wins over a direct/proxy
  // listing of an overlapping domain. The proxy bucket needs an actual proxy
  // outbound to target; with no xray endpoints it is dropped (no valid tag).
  const cdl = opts.customDomainLists;
  const customDomainRules: Record<string, unknown>[] = cdl
    ? [
        ...(cdl.block.length ? [{ type: 'field', domain: cdl.block, outboundTag: 'block' }] : []),
        ...(cdl.direct.length ? [{ type: 'field', domain: cdl.direct, outboundTag: 'direct' }] : []),
        ...(cdl.proxy.length && proxyTags.length > 0
          ? [{ type: 'field', domain: cdl.proxy, outboundTag: proxyTags[0] }]
          : []),
      ]
    : [];

  // A `proxy` rule goes where the catch-all goes: the balancer, else the first
  // proxy; with no proxy at all it is left out (the catch-all is direct).
  const proxyTarget: XrayProxyTarget = balancerActive
    ? { balancerTag: 'balancer-auto' }
    : proxyTags.length > 0
      ? { outboundTag: proxyTags[0]! }
      : null;
  const splitRules = xrayDeviceRules(deviceRules, proxyTarget);
  const dnsPlan = dnsPlanFor(opts, endpoints, splitDns, proxyTarget);

  // forRouter (XKeen) drops log and the inbound; the router owns those.
  if (opts.forRouter) {
    delete cfg.log;
    delete cfg.inbounds;
  }
  const named =
    opts.remarks && !opts.forRouter && cfg.remarks === undefined
      ? { remarks: opts.remarks, ...cfg }
      : cfg;
  const config = fillXrayFrame(named, {
    // The panel's routing (split DNS, custom rules and lists, the preset)
    // only where the frame asks for it.
    dns: routing ? (dnsPlan?.dns ?? splitDns) : null,
    dnsLead: routing ? dnsPlan : null,
    dnsMerge: routing && dnsMerge,
    head: proxyOutbounds,
    // TLS-fragment - the freedom dialer the proxy outbounds tunnel through.
    // Only appended when on, so the off path stays byte-identical.
    tail: tlsFragment
      ? [{ tag: fragmentTag, protocol: 'freedom', settings: { fragment: { ...TLS_FRAGMENT_SETTINGS } } }]
      : [],
    // R3-b custom rules first, then R3 custom domain lists, then the preset.
    rules: routing ? [...(opts.customRules ?? []), ...customDomainRules, ...splitRules] : [],
    split: routing && splitRules.length > 0,
    onDemand: routing && (splitDns !== null || ownIpRule(opts, splitRules)),
    balancers,
    catchAll: balancerActive
      ? { type: 'field', network: 'tcp,udp', balancerTag: 'balancer-auto' }
      : proxyTags.length > 0
        ? { type: 'field', network: 'tcp,udp', outboundTag: proxyTags[0] }
        : { type: 'field', network: 'tcp,udp', outboundTag: 'direct' },
  });
  if (observatory) config.observatory = observatory;
  return JSON.stringify(config, null, 2) + '\n';
}

/**
 * An operator's own preset with a rule on addresses (geoip: or a network): the
 * same dead route as a built-in split's under IPIfNonMatch, so it gets the same
 * IPOnDemand (milestone 17.6). An own preset with domain rules only keeps
 * IPIfNonMatch, as before.
 */
function ownIpRule(opts: XrayJsonBuildOpts, splitRules: readonly Record<string, unknown>[]): boolean {
  return opts.ownPresetRules !== undefined && splitRules.some((r) => r.ip !== undefined);
}

/**
 * The panel's pieces into an xray frame (A-236), the same for the single
 * config and for each element of the array:
 *   - split DNS right after `log` (first when there is no log), unless the
 *     frame has its own `dns`; with `iceslab: { dns: merge }` the frame's `dns`
 *     instead takes the operator's DNS rules' servers ahead of its own `servers`
 *     (its other fields stay) and the rest of the rules' pieces go in as without
 *     one; a `dns` that is not an object, or whose `servers` is not a list, wins whole;
 *   - the proxy outbounds before the frame's, the fragment dialer after;
 *   - routing: `domainStrategy` (the frame's, else IPOnDemand under a built-in
 *     split preset or an own one with an address rule, IPIfNonMatch under an own one without, else AsIs), the balancers, the frame's other keys, then the rules:
 *     the panel's, the frame's own, the catch-all last.
 */
function fillXrayFrame(
  frame: Frame,
  p: {
    dns: Record<string, unknown> | null;
    /** The operator's DNS rules (19.4): leading routing rules and the dns outbound, added with `dns` and only when it is. */
    dnsLead: XrayDnsPlan | null;
    /** The frame asks `iceslab: { dns: merge }` (and the panel's routing): its own `dns` takes the rules' servers (19.8). */
    dnsMerge: boolean;
    head: Record<string, unknown>[];
    tail: Record<string, unknown>[];
    rules: Record<string, unknown>[];
    split: boolean;
    /** A built-in split preset (the one with split DNS) or an own one with an address rule: the rule needs IPOnDemand. */
    onDemand: boolean;
    balancers: Record<string, unknown>[] | undefined;
    catchAll: Record<string, unknown>;
  },
): Frame {
  // A frame with a `dns` of its own wins whole: none of the DNS rules' pieces is added.
  const ownDns = frame.dns !== undefined;
  const merge = ownDns && p.dnsMerge && p.dnsLead !== null && dnsMergeable('xray-json', frame.dns);
  let cfg = p.dns && !ownDns ? insertAfter(frame, 'log', 'dns', p.dns) : frame;
  if (merge) {
    const own = asObject(frame.dns);
    cfg = { ...frame, dns: { ...own, servers: [...p.dnsLead!.servers, ...asArray(own.servers)] } };
  }
  const lead = ownDns && !merge ? null : p.dnsLead;
  const framed = asArray(cfg.outbounds);
  // The frame may already have an outbound of that tag: the rule then leads to it.
  const needDnsOut =
    lead?.outbound === true && ![...p.head, ...framed].some((o) => asObject(o).tag === DNS_OUT_TAG);
  cfg.outbounds = [...p.head, ...framed, ...p.tail, ...(needDnsOut ? [{ tag: DNS_OUT_TAG, protocol: 'dns' }] : [])];
  const r = asObject(cfg.routing);
  const rest = Object.fromEntries(
    Object.entries(r).filter(([k]) => k !== 'domainStrategy' && k !== 'balancers' && k !== 'rules'),
  );
  const balancers = [...(p.balancers ?? []), ...asArray(r.balancers)];
  cfg.routing = {
    // IPOnDemand, not IPIfNonMatch, for the built-in splits: IPIfNonMatch takes
    // its second, IP-based pass only when NO rule matched the first, and the
    // catch-all below is last and always matches, so the pass never comes and
    // the preset's `geoip:ru -> direct` is dead (a foreign domain on a Russian
    // address goes into the tunnel; nothing fails, the split quietly does not
    // split). Cost: every name is resolved before a rule is picked. An own
    // preset keeps IPIfNonMatch, as before.
    domainStrategy: r.domainStrategy ?? (p.onDemand ? 'IPOnDemand' : p.split ? 'IPIfNonMatch' : 'AsIs'),
    ...(balancers.length > 0 ? { balancers } : {}),
    ...rest,
    rules: [...(lead?.lead ?? []), ...p.rules, ...asArray(r.rules), p.catchAll],
  };
  return cfg;
}

/** A4: the route tag in UUID bytes 7-8; lives with the one expansion rule
 *  (cascade-entries.ts), kept importable from here. */
export { withVlessRouteTag } from '../cascade-entries.js';

// `cascadeExitLabel` lived here until 2026-08-15. It suffixed a label with the
// host remark whenever the host was named, which it did per endpoint, blind to
// whether anything actually collided: labels that needed no differentiator got
// one, and two entries of a pool (a real collision) got the same suffix rule
// applied from two places that could not see each other. Making labels unique
// needs the whole list at once, so it now happens once in
// subscription.service (disambiguateCascadeLabels) and every format inherits it.

/**
 * A1 array format (T1 skeleton + T2 routing + hy2). A top-level JSON array of
 * standalone configs, one per xray OR hysteria endpoint, each with its own
 * `remarks` (server name), SOCKS inbound, outbounds (its proxy + direct + block)
 * and per-config routing. This is what Happ / V2RayTun parse as N separate
 * servers;
 * the single-config buildXrayJson (one config, N outbounds) they read as one
 * server, which is the migration blocker this closes.
 *
 * A4 (route-profiles, exit selection): an xray endpoint whose node is a balancer-
 * cascade entry carries `cascadeExits`. Such an endpoint expands into one config
 * PER exit instead of one: same entry host/transport, UUID bytes 7-8 set to the
 * exit index+1 (the node's `vlessRoute:<i+1> -> cascade-link-out-<i>` rule pins
 * it), remark = exit name. The client picks the exit by picking the server.
 *
 * T2: each config carries the SAME routing surface the single-config builder
 * does (custom rules, custom domain lists, split preset + split DNS, TLS-
 * fragment), but every "proxy" target is THIS config's own proxy rather than a
 * shared first-outbound. buildXrayJson stays untouched, the balancer bundle
 * still needs it.
 */
export function buildXrayJsonArray(
  endpoints: SubscriptionEndpoint[],
  opts: XrayJsonBuildOpts = {},
): string {
  // xray endpoints AND hysteria endpoints, in endpoint order so the array order
  // matches the reference. A hysteria endpoint xray cannot trust is left out
  // (hysteriaUsableInXray). Other protocols are skipped, this is an xray/hy2
  // surface.
  const supported = endpoints.filter((e) => carriedXray(e) || hysteriaUsableInXray(e));
  const deviceRules = presetRules(opts);
  const splitDns = splitDnsFor(opts, endpoints);
  const tlsFragment = opts.tlsFragment === true;
  const cdl = opts.customDomainLists;
  const frame = opts.frame ?? defaultFrame('xray-json-array');

  // Builds one standalone config. `remark` is the client-facing server label:
  // the node name normally, the exit name for an A4 route-profile expansion.
  const makeConfig = (e: SubscriptionEndpoint, remark: string) => {
    // Per-protocol primary outbound + tag. TLS-fragment is xray-only (it splits
    // the TCP ClientHello; hy2 rides QUIC, nothing to fragment). The tag is the
    // endpoint's own id, so it can collide with neither `fragment` nor a sibling
    // config's tag.
    const isXray = e.protocol === 'xray';
    const tag = endpointTag(e);
    const fragmentTag = 'fragment';
    const applyFragment = tlsFragment && isXray;
    const { cfg, routing, dnsMerge, outbounds } = openFrame(frame);
    const primary = isXray
      ? buildProxyOutbound(e, applyFragment, fragmentTag, tag, opts.outbounds ?? outbounds ?? 'nested')
      : buildHysteriaOutbound(e, tag);

    const fragment: Record<string, unknown>[] = applyFragment
      ? [{ tag: fragmentTag, protocol: 'freedom', settings: { fragment: { ...TLS_FRAGMENT_SETTINGS } } }]
      : [];

    // R3 custom domain lists, this config's own outbound is the only proxy target.
    const customDomainRules: Record<string, unknown>[] = cdl
      ? [
          ...(cdl.block.length ? [{ type: 'field', domain: cdl.block, outboundTag: 'block' }] : []),
          ...(cdl.direct.length ? [{ type: 'field', domain: cdl.direct, outboundTag: 'direct' }] : []),
          ...(cdl.proxy.length ? [{ type: 'field', domain: cdl.proxy, outboundTag: tag }] : []),
        ]
      : [];

    // A `proxy` rule goes to this config's own proxy.
    const splitRules = xrayDeviceRules(deviceRules, { outboundTag: tag });
    const dnsPlan = dnsPlanFor(opts, endpoints, splitDns, { outboundTag: tag });

    // A-236 step 3: each element is the frame (the operator's xray-json-array
    // template or the Default: log, SOCKS inbound, direct and block, the
    // torrent-off rule), with the remark on top, this endpoint's outbound
    // first, and the catch-all through it last. Precedence of the rules
    // mirrors buildXrayJson: custom rules, domain lists, the preset, then the
    // frame's own (the Default's torrent rule).
    delete cfg.remarks;
    // A-236 step 6: the host's line under the server name, `meta` beside
    // `remarks` as Happ reads it (happ.su dev-docs/app-management, read 24.10),
    // as text; only on the endpoints the route left it on (the apps that show
    // one). A frame's own `meta` keeps its other keys.
    let meta: Record<string, unknown> | undefined;
    if (e.serverDescription) {
      const own = cfg.meta && typeof cfg.meta === 'object' && !Array.isArray(cfg.meta) ? (cfg.meta as Record<string, unknown>) : {};
      meta = { ...own, serverDescription: e.serverDescription };
      delete cfg.meta;
    }
    return fillXrayFrame(
      { remarks: remark, ...(meta ? { meta } : {}), ...cfg },
      {
        dns: routing ? (dnsPlan?.dns ?? splitDns) : null,
        dnsLead: routing ? dnsPlan : null,
        dnsMerge: routing && dnsMerge,
        head: [primary],
        tail: fragment,
        rules: routing ? [...(opts.customRules ?? []), ...customDomainRules, ...splitRules] : [],
        split: routing && splitRules.length > 0,
        onDemand: routing && (splitDns !== null || ownIpRule(opts, splitRules)),
        balancers: undefined,
        catchAll: { type: 'field', network: 'tcp,udp', outboundTag: tag },
      },
    );
  };

  // A4: an xray endpoint fronting a balancer cascade expands into one config per
  // exit (tag in UUID bytes 7-8), each labelled by its exit. Everything else
  // (hy2, or an xray endpoint with no exits) stays a single config as before.
  // A-262: the routes of a cascade entry come in expanded, one endpoint each,
  // before any format (expandCascadeEntry in generateSubscription).
  const configs = supported.map((e) => makeConfig(e, e.routeLabel ?? e.nodeName));
  return JSON.stringify(configs, null, 2) + '\n';
}
