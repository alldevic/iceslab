import type { LinkCell } from '@iceslab/shared';
import { LINK_PORT_BASE, type LinkCred } from './cascade.config.js';
import { CHAIN_CLASH_API_PORT, CHAIN_TPROXY_PORT, chainSocksPort, chainSocksUser } from './chain.ports.js';
import { chainMatchIsEmpty, type ChainPolicy } from './chain-policy.js';
import type { SharedReceiver } from './link-receivers.js';
import { LINK_TLS_SERVER_NAME, pemLines, type LinkTls } from './link-tls.js';
import { dialFamilyOf, LEG_DNS_TAG, singboxDialFields } from './dial-family.js';

/**
 * The chain as its own process: one sing-box config per node, rendered here.
 *
 * Phase 4. The user's core stops drawing the chain and hands traffic to a
 * loopback socks listener instead; this process owns the stages, the ways out
 * and the protections. The PANEL renders it, verbatim JSON, for the same
 * reason it has always rendered the xray cascade fragments: one renderer, one
 * chain engine, and a described shape in the middle would only go stale
 * against the engine's own schema.
 *
 * ⚠ Every shape below was checked against the pinned sing-box v1.13.14 with
 * `sing-box check`, not read off a document: the rule ACTIONS (sniff,
 * hijack-dns, reject+method, route+outbound), the socks inbound with users,
 * the vless link with REALITY on both ends, the SS2022 link, and matching a
 * transit's traffic by the link user it arrived on. The tests re-ask the
 * binary, so this comment cannot quietly become false.
 */

/** The loopback ports the user's core hands traffic over on. Shared with the
 *  xray side of the handover, which is why they live in their own file. */
export { CHAIN_SOCKS_BASE, chainSocksPort } from './chain.ports.js';

export type ChainRole = 'entry' | 'transit' | 'exit';

/**
 * How the chain chooses between several ways of getting somewhere.
 *
 * The numbers are NOT sing-box defaults: they are the ones the xray entry has
 * been measuring with, moved across unchanged, so the handover does not quietly
 * change how fast a dead hop is noticed. `interval` IS the failure-detection
 * window (a leg that fails its probe drops out of the group), and it was
 * shortened to a minute on 2026-08-15 after a stopped Dutch exit kept receiving
 * traffic from one entry while the other had already moved on.
 *
 * `tolerance` has no counterpart on the xray side, where `leastPing` simply
 * takes the lowest number. 50ms of hysteresis keeps two legs that measure the
 * same within noise from swapping on every probe, which costs a reconnect each
 * time for no gain.
 */
export const CHAIN_PROBE_URL = 'https://www.gstatic.com/generate_204';
export const CHAIN_PROBE_INTERVAL = '1m';
export const CHAIN_PROBE_TOLERANCE_MS = 50;
/** 23.3: the tolerance of a group that holds a backup link, so the choice does
 *  not flap between links for a few milliseconds. A panel setting. */
export const CHAIN_BACKUP_TOLERANCE_MS = 300;

/** 23.3: the probe settings of the panel; absent fields are the constants above. */
export interface ChainProbe {
  interval?: string;
  toleranceMs?: number;
  backupToleranceMs?: number;
  /** 23.8: seconds the primary must be healthy before the agent returns a group to it (`linkReturnAfter`). */
  returnAfterSec?: number;
  /** 24.3: set only when the operator set them (`linkReturnProbes`, `linkReturnBackoffMax`, `chainRollbackSec`). */
  returnProbes?: number;
  returnBackoffMax?: number;
  rollbackSec?: number;
}

/** 23.8: a probe interval (`30s`, `1m`, `2h`) in seconds. */
export function probeIntervalSeconds(interval: string): number {
  const n = Number.parseInt(interval, 10);
  const unit = interval.slice(-1);
  return n * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
}

/** A leg out of this node, towards the next hop, carrying one direction. */
export interface ChainLegOut {
  /** Direction this leg serves. 0 = the Auto line. */
  tag: number;
  /** Public host of the node on the other end, or, for a leg riding an AWG
   *  tunnel, the tunnel's inner address on that end. */
  host: string;
  cred: LinkCred;
  /**
   * Phase 8: the tunnel interface this leg is bound to (`awg-l<n>`), or absent
   * for a leg over the internet. Rendered as `bind_interface`, which is what
   * makes the leg fail CLOSED: with the tunnel down the dial fails, instead of
   * finding the default route and leaving from this node's own country.
   */
  via?: string;
  /**
   * Shadowsocks only: the server key of a receiver that several senders dial.
   * The password is then `<server key>:<this leg's key>`, the SS2022 multi-user
   * form. Absent for every other leg, which dials with its own key alone.
   */
  serverPsk?: string;
  /**
   * 23.3: this leg is the backup of `rank` (1..3) beside the primary leg `of`
   * (its index among this direction's primary legs, in input order). Absent on
   * a primary. A direction with no backup renders as before.
   */
  backup?: { rank: number; of: number };
}

/**
 * A way out through a server that is not ours, phase 10: a named outbound a
 * direction stands on, dialled by the node of the last position. `config` is
 * the outbound's as the panel validated it (named-outbounds.schemas.ts).
 */
export interface ChainForeignOut {
  /** Direction this outbound serves. */
  tag: number;
  type: 'vless' | 'socks';
  config: Record<string, unknown>;
}

/** The leg this node RECEIVES on, with one credential per direction. */
export interface ChainLegIn {
  cred: LinkCred;
  /**
   * Which direction each arriving credential belongs to.
   *
   * `shortId` is the REALITY short id of THAT leg. The keypair belongs to this
   * node (one listener, one `private_key`, which is all the engine takes), and
   * the short ids are per leg and travel as a list: measured against sing-box
   * 1.13.14, `short_id` on an inbound is a list and on an outbound a single
   * string, which is exactly this shape.
   */
  clients: { tag: number; uuid?: string; shortId?: string }[];
  /**
   * Phase 8: the addresses the listener binds, one listener per address.
   * Absent is `0.0.0.0`, one listener, as every leg had. When every leg into
   * this node rides an AWG tunnel, these are the tunnels' inner addresses on
   * this end, so the leg's port is not open to the internet at all.
   */
  listen?: string[];
  /**
   * 18.8: the node's agent reports the `::` stack, so the default listener
   * binds `::` (both families) rather than `0.0.0.0`. Without it, and without
   * `listen`, the render is what it always was.
   */
  dualStack?: boolean;
  /**
   * Several senders into this node on a shadowsocks / hy2 / tuic step (a pool
   * on the previous step): the listener takes one user per distinct credential,
   * and `cred` supplies the node's TLS pair, salt and server key. Absent for
   * one sender, whose listener is what it always was.
   */
  shared?: SharedReceiver;
}

export interface ChainRenderInput {
  role: ChainRole;
  /** Password for every socks listener. Generated panel-side, kept on the node. */
  socksPassword: string;
  /** Direction tags this node offers the user core. Entry only. */
  directionTags?: number[];
  /** Legs out of here, one per direction. Empty on an exit. */
  out?: ChainLegOut[];
  /** Phase 10: named outbounds this node dials, one per direction standing on
   *  one. Only the last position has any. */
  foreign?: ChainForeignOut[];
  /** The leg arriving here. Absent on an entry. */
  in?: ChainLegIn;
  /**
   * 23.3: the backup links arriving here, one listener each (`link-in-b<rank>`)
   * beside the primary one. Absent when none arrives.
   */
  backupIn?: { rank: number; leg: ChainLegIn }[];
  /** 23.3: panel probe settings; absent = the constants, byte for byte. */
  probe?: ChainProbe;
  /**
   * 23.3: the secret of the clash_api this node draws when one of its ways out
   * is a group with a backup link (chainClashSecret). Without a backup group no
   * clash_api is drawn whatever this holds.
   */
  clashSecret?: string;
  /**
   * The route policies (A4) this ENTRY carries out, phase 9.3, one per
   * ordinal >= 1. Each hands-off user `p<ordinal>` gets its block and direct
   * rules; `p0`, the plain profile, gets none. Ignored off an entry: a transit
   * and an exit see links, not users.
   */
  policies?: ChainPolicy[];
  /** The rule-sets those policies name, local files in the geo directory. */
  ruleSets?: { tag: string; path: string }[];
  /**
   * t07-wire: the entry's users arrive by TPROXY off an awg interface, not by
   * socks. Entry only. There is no user on such a connection (the kernel
   * steered a packet, nobody logged in), so the policy is gated on the
   * INBOUND: `ordinal` is the cascade's entry policy, 0 for the plain profile,
   * which draws no rules. Every such connection goes to the Auto line.
   *
   * 18.12: `ipv6` when an interface of the entry carries IPv6 in the tunnel, so the
   * agent's TPROXY for IPv6 has a listener to steer to, `::1` on the same port
   * under its own tag, and it is gated, routed and policed like the first one.
   * Absent, the config is the one of before, byte for byte.
   */
  tproxy?: { ordinal: number; ipv6?: boolean };
  /**
   * E53: the node policy of an EXIT, as route rules (chainNodePolicyOf), and
   * the WARP egress its rules route into. The rule-sets they name travel in
   * `ruleSets`. Exit only: that is where the cascade's traffic leaves.
   */
  exitPolicy?: { rules: Json[]; warp?: ChainWarp };
  /**
   * 21.1: the node policy of an ENTRY whose users arrive from cores other than
   * xray (a hysteria, sing-box or WireGuard-family hand-off): the same rules as
   * an exit's, drawn here because those cores draw no policy of their own and
   * their users left the entry country directly, past the operator's split. A
   * `cascade` rule is already an `out-d<tag>` of this chain (rendered only when
   * that way out exists here).
   *
   * `bound`: xray is among the entry's protocols. Its users have been through
   * the node's xray policy already, so the rules are gated on the non-xray
   * hand-offs alone: the socks user `handoffUser` and the tproxy listener.
   * Without it (no xray) the rules take every connection of the entry.
   */
  entryNodePolicy?: { rules: Json[]; warp?: ChainWarp; bound?: boolean };
  /**
   * 21.1: the socks user the non-xray hand-offs arrive as when the entry also
   * serves xray (`h<ordinal>`, chainHandoffUser). Added to the socks listeners'
   * users, and the entry policy `ordinal` it stands under gates on it as well.
   */
  handoffUser?: { name: string; ordinal: number };
  /**
   * This node's own address in the panel, which the next hops' firewalls name
   * as the source of its legs (linkIngress.allowFrom). A leg to a hostname is
   * dialled over that address's family (dial-family.ts). Absent: no pin.
   */
  selfHost?: string;
  /**
   * 18.8: this node leaves by IPv6 (nodeExitsViaIpv6), so `direct` resolves
   * names preferring IPv6, as the agent's own sing-box does (singbox
   * directOutbound). Absent: `direct` as before.
   */
  egressIpv6?: boolean;
}

/** The exit's Cloudflare WARP egress, from the node's registered account. */
export interface ChainWarp {
  privateKey: string;
  address: string[];
  /** Cloudflare's well-known values when the account does not say. */
  publicKey?: string;
  endpoint?: string;
  reserved?: number[];
  mtu?: number;
}

/** The same defaults the agent's xray renders WARP with (xray/config.go). */
const WARP_DEFAULT_PUBLIC_KEY = 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=';
const WARP_DEFAULT_ENDPOINT = '162.159.192.1:2408';
const WARP_DEFAULT_MTU = 1280;

/**
 * WARP as a sing-box 1.13 wireguard ENDPOINT: the wireguard outbound is gone
 * from that version, an endpoint takes its place and is routed to by tag like
 * an outbound. `system: false`, so no interface appears on the node.
 */
function warpEndpoint(w: ChainWarp): Json {
  const ep = w.endpoint || WARP_DEFAULT_ENDPOINT;
  const at = ep.lastIndexOf(':');
  const host = at > 0 ? ep.slice(0, at).replace(/^\[|\]$/g, '') : ep;
  const port = at > 0 ? Number.parseInt(ep.slice(at + 1), 10) || 2408 : 2408;
  return {
    type: 'wireguard',
    tag: 'warp',
    system: false,
    mtu: w.mtu || WARP_DEFAULT_MTU,
    address: w.address.map((a) => (a.includes('/') ? a : a.includes(':') ? `${a}/128` : `${a}/32`)),
    private_key: w.privateKey,
    peers: [
      {
        address: host,
        port,
        public_key: w.publicKey || WARP_DEFAULT_PUBLIC_KEY,
        allowed_ips: ['0.0.0.0/0', '::/0'],
        ...(w.reserved && w.reserved.length === 3 ? { reserved: w.reserved } : {}),
      },
    ],
  };
}

type Json = Record<string, unknown>;

/** Outbound tag for a direction. Names the DIRECTION, so it survives the node
 *  behind it being replaced. */
function outTag(tag: number): string {
  return `out-d${tag}`;
}

/** Inbound tag for the socks listener of a direction. */
function socksTag(tag: number): string {
  return `in-d${tag}`;
}

/** Inbound tag of the tproxy listener an AmneziaWG entry's packets land on. */
export const TPROXY_IN_TAG = 'in-tproxy';
/** 18.12: the same listener on `::1`, for the IPv6 of an interface that carries it. */
export const TPROXY6_IN_TAG = 'in-tproxy6';

/** The tproxy inbounds a rule gated on "the awg interface's traffic" names. */
function tproxyTags(tproxy: { ipv6?: boolean }): string[] {
  return tproxy.ipv6 ? [TPROXY_IN_TAG, TPROXY6_IN_TAG] : [TPROXY_IN_TAG];
}

/** One leg INSIDE a pooled direction. Only used when a direction has more than
 *  one, so a direction with a single way on keeps `out-d<tag>` on the leg
 *  itself and its config does not change shape for a feature it does not use. */
function poolLegTag(tag: number, idx: number): string {
  return `${outTag(tag)}-${idx}`;
}

/** 23.3: the backup of `rank` beside the primary leg `idx` of a direction. */
function backupLegTag(tag: number, idx: number, rank: number): string {
  return `${poolLegTag(tag, idx)}-b${rank}`;
}

/** 23.3: the inbound a backup link of `rank` arrives on. */
function backupInTag(rank: number): string {
  return `link-in-b${rank}`;
}

/** The Auto line's direction tag. Zero by construction: direction tags are
 *  issued from a counter starting at 1, so nothing else can claim it. */
const AUTO_TAG = 0;

/**
 * A group that picks the fastest of what it is given.
 *
 * This is what the xray entry's `observatory` + `leastPing` pair becomes once
 * the choosing moves into the chain process. Two shapes use it and they mean
 * different things: across the legs of ONE direction it answers "which of these
 * interchangeable nodes is fastest", and across directions it is the Auto line,
 * "fastest way out of here at all".
 */
function urltestOutbound(tag: string, over: string[], probe?: ChainProbe, backup = false, interrupt = backup): Json {
  return {
    type: 'urltest',
    tag,
    outbounds: over,
    url: CHAIN_PROBE_URL,
    interval: probe?.interval ?? CHAIN_PROBE_INTERVAL,
    tolerance: backup
      ? (probe?.backupToleranceMs ?? CHAIN_BACKUP_TOLERANCE_MS)
      : (probe?.toleranceMs ?? CHAIN_PROBE_TOLERANCE_MS),
    // 23.3: a group with a backup moves its connections as soon as the choice
    // changes, so a dead primary does not hold them until their own timeouts.
    ...(interrupt ? { interrupt_exist_connections: true } : {}),
  };
}

/**
 * 23.8: the group of a direction that holds a backup link. A `selector`, not a
 * urltest: the agent decides who carries the traffic (the primary while it is
 * healthy, the backup only for the time of an outage), because the fastest
 * member is not the one the operator asked for. Members go by rank; the first
 * is the default, and a chosen member change cuts the open connections.
 */
function selectorOutbound(tag: string, members: string[]): Json {
  return { type: 'selector', tag, outbounds: members, default: members[0]!, interrupt_exist_connections: true };
}

/** The name a link credential carries, which is how a TRANSIT tells directions
 *  apart: it sees an internal link, not a user, so the only thing that says
 *  "this is headed for direction 7" is which credential it arrived on. */
export function chainLinkUser(tag: number): string {
  return `lnk-d${tag}`;
}

/**
 * Which CELL a stored credential is, as the renderer branches on it.
 *
 * ⚠ A cell is not the same dictionary as a protocol, and this function is the
 * one place the two meet: `LinkCred.protocol` is what the panel stored when the
 * leg was generated, `LinkCell` is what this file renders. Today they coincide
 * on the two cells that exist; phase 5 adds `hy2` and `tuic`, which have no
 * `LinkCred` variants yet, and this is where they will be recognised.
 *
 * Written as a function rather than read inline so the switches below branch on
 * ONE vocabulary. They used to ask `cred.protocol === 'shadowsocks'` and treat
 * everything else as vless, which is the shape that silently turns an unknown
 * cell into a vless leg.
 */
function cellOf(cred: LinkCred): LinkCell {
  return cred.protocol;
}

/**
 * The TLS block a QUIC leg wears, on either end.
 *
 * ⚠ INLINE PEM, no path on the node, and `insecure: false` on the dialling
 * side with the SAME certificate as a pin. Both halves of that are the point:
 * a path means the key lives outside the panel, and `insecure: true` means the
 * next hop is whoever answers on that address first. Asked of sing-box 1.13.14
 * with `check`: inline `certificate` / `key` are accepted on both sides.
 *
 * The name is a constant, not a domain: a leg has no name to verify, so the
 * trust anchor IS the certificate, and the SNI exists because TLS insists.
 */
function legTlsIn(tls: LinkTls, sni?: string): Json {
  return {
    enabled: true,
    server_name: sni ?? LINK_TLS_SERVER_NAME,
    // 24.6: a leg minted with a name speaks h3, like the QUIC it imitates.
    ...(sni ? { alpn: ['h3'] } : {}),
    certificate: pemLines(tls.certPem),
    key: pemLines(tls.keyPem),
  };
}

function legTlsOut(tls: LinkTls, sni?: string): Json {
  return {
    enabled: true,
    // Never true. See above.
    insecure: false,
    server_name: sni ?? LINK_TLS_SERVER_NAME,
    ...(sni ? { alpn: ['h3'] } : {}),
    certificate: pemLines(tls.certPem),
  };
}

function hy2Outbound(tag: number, host: string, cred: Extract<LinkCred, { protocol: 'hy2' }>): Json {
  return {
    type: 'hysteria2',
    tag: outTag(tag),
    server: host,
    server_port: cred.port,
    password: cred.authPassword,
    // Salamander, so the leg does not look like QUIC-with-a-hat-on. Both ends
    // carry the same salt or neither end sees the other's packets as valid.
    obfs: { type: 'salamander', password: cred.obfsPassword },
    tls: legTlsOut(cred.tls),
  };
}

function tuicOutbound(
  tag: number,
  host: string,
  cred: Extract<LinkCred, { protocol: 'tuic' }>,
): Json {
  return {
    type: 'tuic',
    tag: outTag(tag),
    server: host,
    server_port: cred.port,
    uuid: cred.uuid,
    password: cred.password,
    congestion_control: cred.congestion,
    tls: legTlsOut(cred.tls, cred.sni),
  };
}

/** A user per distinct sender, named like the vless link users. */
function sharedUsers<T>(shared: SharedReceiver, one: (c: LinkCred) => T): (T & { name: string })[] {
  return shared.users.map((u) => ({ ...one(u.cred), name: chainLinkUser(u.tag) }));
}

function hy2Inbound(cred: Extract<LinkCred, { protocol: 'hy2' }>, shared?: SharedReceiver): Json {
  return {
    type: 'hysteria2',
    tag: 'link-in',
    listen: '0.0.0.0',
    listen_port: cred.port,
    users: shared
      ? sharedUsers(shared, (c) => ({ password: (c as typeof cred).authPassword }))
      : [{ password: cred.authPassword }],
    obfs: { type: 'salamander', password: cred.obfsPassword },
    tls: legTlsIn(cred.tls),
  };
}

function tuicInbound(cred: Extract<LinkCred, { protocol: 'tuic' }>, shared?: SharedReceiver): Json {
  return {
    type: 'tuic',
    tag: 'link-in',
    listen: '0.0.0.0',
    listen_port: cred.port,
    users: shared
      ? sharedUsers(shared, (c) => ({ uuid: (c as typeof cred).uuid, password: (c as typeof cred).password }))
      : [{ uuid: cred.uuid, password: cred.password }],
    congestion_control: cred.congestion,
    tls: legTlsIn(cred.tls, cred.sni),
  };
}

function vlessOutbound(tag: number, host: string, cred: Extract<LinkCred, { protocol: 'vless' }>): Json {
  const out: Json = {
    type: 'vless',
    tag: outTag(tag),
    server: host,
    server_port: cred.port,
    uuid: cred.uuid,
    // Named only when the other end names it, see the listener. Asking for a
    // flow the server does not offer is refused at the handshake, and `check`
    // accepts the mismatch on both sides, so nothing but this rule prevents it.
    ...(cred.reality ? { flow: 'xtls-rprx-vision' } : {}),
  };
  if (cred.reality) {
    out.tls = {
      enabled: true,
      server_name: cred.reality.serverName,
      // ⚠ MEASURED, and not optional: sing-box 1.13.14 refuses a reality client
      // without it, "uTLS is required by reality client". `firefox` rather than
      // `chrome` so this renderer and the legacy xray one present the same
      // fingerprint: two engines drawing one leg should not be distinguishable
      // from each other by the thing whose whole job is to look ordinary.
      utls: { enabled: true, fingerprint: 'firefox' },
      // A single string here, a LIST on the listener. Measured: an array is
      // refused, "cannot unmarshal array into ... short_id of type string".
      reality: { enabled: true, public_key: cred.reality.publicKey, short_id: cred.reality.shortId },
    };
  }
  return out;
}

function ssOutbound(
  tag: number,
  host: string,
  cred: Extract<LinkCred, { protocol: 'shadowsocks' }>,
  serverPsk?: string,
): Json {
  return {
    type: 'shadowsocks',
    tag: outTag(tag),
    server: host,
    server_port: cred.port,
    method: cred.method,
    password: serverPsk ? `${serverPsk}:${cred.psk}` : cred.psk,
  };
}

/**
 * A named outbound as a sing-box outbound, phase 10.
 *
 * vless over raw TCP only and socks5 only, the set the panel accepts. The
 * fields map one to one from the stored config, and nothing is added that the
 * operator did not write, with one exception: a REALITY client without a uTLS
 * fingerprint is refused by sing-box 1.13.14 ("uTLS is required by reality
 * client"), so an unset fingerprint there is `firefox`, the one the legs wear.
 */
function foreignOutbound(f: ChainForeignOut): Json {
  const c = f.config;
  if (f.type === 'socks') {
    return {
      type: 'socks',
      tag: outTag(f.tag),
      server: c.server,
      server_port: c.port,
      version: '5',
      ...(typeof c.username === 'string' ? { username: c.username, password: c.password } : {}),
    };
  }
  const out: Json = {
    type: 'vless',
    tag: outTag(f.tag),
    server: c.server,
    server_port: c.port,
    uuid: c.uuid,
    ...(typeof c.flow === 'string' ? { flow: c.flow } : {}),
  };
  if (c.security === 'tls' || c.security === 'reality') {
    const reality = c.security === 'reality';
    const fingerprint = typeof c.fingerprint === 'string' ? c.fingerprint : reality ? 'firefox' : undefined;
    out.tls = {
      enabled: true,
      ...(typeof c.sni === 'string' ? { server_name: c.sni } : {}),
      ...(Array.isArray(c.alpn) && c.alpn.length > 0 ? { alpn: c.alpn } : {}),
      ...(fingerprint ? { utls: { enabled: true, fingerprint } } : {}),
      ...(reality
        ? { reality: { enabled: true, public_key: c.realityPublicKey, short_id: c.realityShortId ?? '' } }
        : {}),
    };
  }
  return out;
}

/**
 * The listener this node receives a leg on, one branch per CELL.
 *
 * A switch and not an if, so that adding a cell to LINK_CELLS without a branch
 * here is a compile error rather than a leg quietly rendered as vless. The
 * guard beside this file reads these branch labels.
 */
function linkInbound(leg: ChainLegIn): Json {
  switch (cellOf(leg.cred)) {
    case 'shadowsocks':
      return ssInbound(leg.cred as Extract<LinkCred, { protocol: 'shadowsocks' }>, leg.shared);
    case 'hy2':
      return hy2Inbound(leg.cred as Extract<LinkCred, { protocol: 'hy2' }>, leg.shared);
    case 'tuic':
      return tuicInbound(leg.cred as Extract<LinkCred, { protocol: 'tuic' }>, leg.shared);
    case 'vless':
      return vlessInbound(leg);
    default: {
      // Unreachable while LINK_CELLS and the branches above agree, which is
      // what the composition guard exists to keep true. If it ever is reached,
      // rendering nothing beats rendering the wrong cell: a leg that does not
      // come up is visible, a leg that comes up as the wrong protocol is a
      // chain that silently carries traffic the operator did not choose.
      const cell: never = cellOf(leg.cred) as never;
      throw new Error(`chain: no inbound renderer for link cell ${String(cell)}`);
    }
  }
}

/** SS2022 carries one key per listener, so a shadowsocks leg cannot tell
 *  directions apart by credential. It is the cell the operator chose, and the
 *  routing falls back to the default way out for it.
 *
 *  No `network`: tcp and udp both, so UDP through the cascade rides the leg.
 *  The port check holds both sockets for it (LINK_CELL_TRANSPORTS, A-117). */
function ssInbound(cred: Extract<LinkCred, { protocol: 'shadowsocks' }>, shared?: SharedReceiver): Json {
  return {
    type: 'shadowsocks',
    tag: 'link-in',
    listen: '0.0.0.0',
    listen_port: cred.port,
    method: cred.method,
    // Several senders: SS2022 multi-user. `password` is the node's server key
    // and each sender dials as `<server key>:<its key>`.
    password: cred.psk,
    ...(shared
      ? { users: sharedUsers(shared, (c) => ({ password: (c as typeof cred).psk })) }
      : {}),
  };
}

function vlessInbound(leg: ChainLegIn): Json {
  const cred = leg.cred as Extract<LinkCred, { protocol: 'vless' }>;
  const reality = cred.reality;
  const inbound: Json = {
    type: 'vless',
    tag: 'link-in',
    listen: '0.0.0.0',
    listen_port: cred.port,
    users: leg.clients.map((c) => ({
      uuid: c.uuid ?? cred.uuid,
      name: chainLinkUser(c.tag),
      // ⚠ VISION is per USER and both ends must name it. The dialling side of
      // this very file used to set it unconditionally while the listener set it
      // for nobody, which is a pair that completes no handshake: the server
      // rejects a client that asks for a flow it does not offer. Tied to the
      // block on both sides now, so the two cannot drift apart again.
      ...(reality ? { flow: 'xtls-rprx-vision' } : {}),
    })),
  };
  if (reality) {
    const [handshakeServer, handshakePort] = splitDest(reality.dest, reality.serverName);
    inbound.tls = {
      enabled: true,
      server_name: reality.serverName,
      reality: {
        enabled: true,
        // From the STORED dest, not rebuilt from the server name. The two are
        // the same today and `check` accepts an inbound with no handshake block
        // at all, so nothing but this would notice them drifting apart.
        handshake: { server: handshakeServer, server_port: handshakePort },
        private_key: reality.privateKey,
        /**
         * Every short id that arrives on this listener, not just the first.
         *
         * One node, one listener, one `private_key`: that is all the engine
         * takes, so the keypair belongs to the RECEIVING node and the short ids
         * are per leg. Rendering only `[cred.shortId]` was right while a leg
         * had a listener of its own and silently drops every other direction's
         * leg the moment a step carries more than one.
         */
        short_id: shortIdsOf(leg),
      },
    };
  }
  return inbound;
}

/**
 * The short ids arriving on one listener, deduplicated and in a stable order.
 *
 * The cred's own is included because a leg that carries a single direction has
 * its short id there and nowhere else. An empty result is impossible while the
 * block exists, and would be refused by the engine if it were.
 */
function shortIdsOf(leg: ChainLegIn): string[] {
  const cred = leg.cred as Extract<LinkCred, { protocol: 'vless' }>;
  const ids = [
    ...leg.clients.map((c) => c.shortId),
    ...(cred.reality ? [cred.reality.shortId] : []),
  ].filter((s): s is string => typeof s === 'string' && s.length > 0);
  return [...new Set(ids)];
}

/**
 * `host:port` as the credential stores it, with the server name as the fallback.
 *
 * ⚠ MEASURED: sing-box 1.13.14 accepts a reality inbound with NO handshake
 * block at all, so a missing or malformed target is not a config error, it is a
 * leg that comes up and fails every handshake. The fallback is therefore the
 * camouflage name rather than nothing.
 */
function splitDest(dest: string, serverName: string): [string, number] {
  const at = dest.lastIndexOf(':');
  if (at <= 0) return [serverName, 443];
  const port = Number.parseInt(dest.slice(at + 1), 10);
  const host = dest.slice(0, at);
  // A bracketed IPv6 (`[::1]:443`, 24.6) is the host without them.
  return [host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host, Number.isFinite(port) && port > 0 ? port : 443];
}

/**
 * The rules, in the order the traffic meets them, and by ACTION.
 *
 * The order is the design. Sniffing first, because every rule after it that
 * names a domain or a protocol has nothing to match on until it has run.
 * DNS next, so a user's lookups are answered by this node's resolver instead
 * of leaving the chain. Then the two protections, then the operator's policy,
 * then the ways out.
 *
 * The protections come BEFORE the policy on purpose: an operator's rule must
 * not be able to route port 25 or a torrent handshake out of an exit, whatever
 * else it says. They are on every role, not only the exit, because a transit
 * that forwards them has already carried them across a border.
 */
function protectionRules(hijackOnlyOn?: string[]): Json[] {
  return [
    { action: 'sniff' },
    // E56, stand 26.09: an AmneziaWG client's DNS (10.66.66.3 -> 1.1.1.1:53)
    // arrived by TPROXY, was hijacked here and answered by the ENTRY's system
    // resolver, the hoster's RU one, while the traffic left in NL: every CDN
    // answer was a Russian edge. On an entry that takes TPROXY the hijack is
    // kept to the socks listeners (an xray or hysteria user's lookups have
    // always been answered here), and the tunnel's DNS goes on like any UDP,
    // by the entry policy and Auto, to be answered where it leaves.
    hijackOnlyOn
      ? { protocol: 'dns', inbound: hijackOnlyOn, action: 'hijack-dns' }
      : { protocol: 'dns', action: 'hijack-dns' },
    // `drop` rather than the default refusal: a refused connection tells the
    // other end something is filtering, a dropped one looks like the internet.
    { port: [25], action: 'reject', method: 'drop' },
    { protocol: 'bittorrent', action: 'reject', method: 'drop' },
  ];
}

/** How many rules of the block above every role must carry. Exported so the
 *  test counts the same number the renderer writes, and a change has to be
 *  made in one place with a reason. */
export const CHAIN_PROTECTION_RULES = 4;

/**
 * The route policies, gated on the user the entry handed the connection over
 * as. Block before direct, as xray's entry drew them: what a policy blocks is
 * blocked for its holder even inside a domain set it otherwise sends direct.
 * After the protections (an operator's rule must not reopen port 25) and
 * before the ways out (a door placed first matches everything behind it).
 */
function policyRules(
  policies: ChainPolicy[],
  tproxy?: { ordinal: number; ipv6?: boolean },
  handoffUser?: { name: string; ordinal: number },
): Json[] {
  const rules: Json[] = [];
  for (const p of policies) {
    // Who carries this policy: the socks user of its ordinal and, when the
    // entry takes users by TPROXY with this policy, that listener as a whole.
    // 21.1: and the non-xray hand-offs of a mixed entry, who arrive as `h<k>`.
    const gates: Json[] = [
      {
        auth_user: [
          chainSocksUser(p.ordinal),
          ...(handoffUser && handoffUser.ordinal === p.ordinal ? [handoffUser.name] : []),
        ],
      },
    ];
    if (tproxy?.ordinal === p.ordinal) gates.push({ inbound: tproxyTags(tproxy) });
    for (const gate of gates) {
      if (!chainMatchIsEmpty(p.block)) {
        rules.push({ ...gate, ...p.block, action: 'reject', method: 'drop' });
      }
      // E55: by ADDRESS, after the policy's names had their turn. sing-box
      // matches an IP only on an IP, so a request that came in by name is
      // resolved first, for this policy's holders only (the gate), the way
      // xray's IPIfNonMatch resolves a name no domain rule took.
      if (p.blockIp || p.directIp) rules.push({ ...gate, action: 'resolve' });
      if (p.blockIp) rules.push({ ...gate, ...p.blockIp, action: 'reject', method: 'drop' });
      if (!chainMatchIsEmpty(p.direct)) {
        rules.push({ ...gate, ...p.direct, action: 'route', outbound: 'direct' });
      }
      if (p.directIp) rules.push({ ...gate, ...p.directIp, action: 'route', outbound: 'direct' });
    }
  }
  return rules;
}

/**
 * A rule of the node policy bound to who may meet it. A logical rule takes its
 * conditions inside, so the gate goes in as one more of them.
 */
function gatedRule(rule: Json, gate: Json): Json {
  if (rule.type === 'logical' && Array.isArray(rule.rules)) {
    return { ...rule, rules: [gate, ...(rule.rules as Json[])] };
  }
  return { ...gate, ...rule };
}

/**
 * The entry's node policy rules, bound (xray among the protocols) to the
 * non-xray hand-offs, one pass per gate, or as they are (no xray). Empty when
 * bound and there is nobody to bind to.
 */
function entryNodePolicyRules(
  policy: NonNullable<ChainRenderInput['entryNodePolicy']>,
  handoffUser: ChainRenderInput['handoffUser'],
  tproxy: ChainRenderInput['tproxy'],
): Json[] {
  if (!policy.bound) return policy.rules;
  const gates: Json[] = [];
  if (handoffUser) gates.push({ auth_user: [handoffUser.name] });
  if (tproxy) gates.push({ inbound: tproxyTags(tproxy) });
  return gates.flatMap((gate) => policy.rules.map((r) => gatedRule(r, gate)));
}

/**
 * One node's chain config.
 *
 * Pure: everything it needs arrives in the input, and the same input renders
 * the same bytes. That is what makes a golden meaningful and what lets the
 * test ask the engine about the result without a database or a node.
 */
export function renderChainConfig(input: ChainRenderInput): Json {
  const inbounds: Json[] = [];
  const outbounds: Json[] = [];
  const isEntry = input.role === 'entry';
  const policies = isEntry ? (input.policies ?? []) : [];
  const tproxy = isEntry ? input.tproxy : undefined;
  const rules: Json[] = [
    ...protectionRules(tproxy ? (input.directionTags ?? []).map(socksTag) : undefined),
  ];
  // 21.1: the entry's node policy, after the protections (an operator's rule
  // must not reopen port 25) and before the route policies. The geo split of
  // the node came before the route policies in the old fork's entry as well.
  const entryNodePolicy = isEntry ? input.entryNodePolicy : undefined;
  if (entryNodePolicy) rules.push(...entryNodePolicyRules(entryNodePolicy, input.handoffUser, tproxy));
  rules.push(...policyRules(policies, tproxy, isEntry ? input.handoffUser : undefined));
  // E53: the exit's node policy, after the protections (an operator's rule
  // must not reopen port 25 here either) and before the default way out.
  const exitPolicy = input.role === 'exit' ? input.exitPolicy : undefined;
  if (exitPolicy) rules.push(...exitPolicy.rules);

  if (isEntry) {
    // One user per profile the entry can hand over: the plain one and each
    // route policy. One password for all: the user carries the policy, the
    // password only says the connection came from this node's own core.
    const ordinals = [0, ...policies.map((p) => p.ordinal)];
    const users = [
      ...[...new Set(ordinals)].map((o) => ({ username: chainSocksUser(o), password: input.socksPassword })),
      ...(input.handoffUser ? [{ username: input.handoffUser.name, password: input.socksPassword }] : []),
    ];
    for (const tag of input.directionTags ?? []) {
      inbounds.push({
        type: 'socks',
        tag: socksTag(tag),
        listen: '127.0.0.1',
        listen_port: chainSocksPort(tag),
        // Authenticated even on loopback: a VPS has other users, and an open
        // proxy on 127.0.0.1 is an open relay for anyone with a shell.
        users,
      });
    }
    // t07-wire: where the agent's TPROXY rules steer an awg interface's
    // packets. Loopback, both tcp and udp (no `network`), and the shape the
    // Ф7.0 probe ran on se-02. No users: TPROXY carries no login, and the
    // rules that steer here are scoped to the awg interface on the node.
    if (tproxy) {
      inbounds.push({
        type: 'tproxy',
        tag: TPROXY_IN_TAG,
        listen: '127.0.0.1',
        listen_port: CHAIN_TPROXY_PORT,
      });
      // 18.12: sing-box's tproxy inbound takes one `listen` address, so the IPv6
      // one is a second inbound. The kernel steers a packet to the listener of its
      // own family (the agent's ip6tables TPROXY names ::1), so the port is shared.
      if (tproxy.ipv6) {
        inbounds.push({
          type: 'tproxy',
          tag: TPROXY6_IN_TAG,
          listen: '::1',
          listen_port: CHAIN_TPROXY_PORT,
        });
      }
    }
  } else if (input.in) {
    // One listener per address, the same listener each time. The first keeps
    // `link-in` so a node without tunnels renders byte for byte as before; the
    // routing rules below match by link USER, which works on any of them.
    const base = linkInbound(input.in);
    const addrs =
      input.in.listen && input.in.listen.length > 0 ? input.in.listen : [input.in.dualStack ? '::' : '0.0.0.0'];
    addrs.forEach((listen, i) => {
      inbounds.push(i === 0 && listen === '0.0.0.0' ? base : { ...base, tag: i === 0 ? 'link-in' : `link-in-${i}`, listen });
    });
  }
  // 23.3: a backup link is a listener of its own, one per rank, over the
  // internet (never inside a tunnel), on the port its credential names.
  for (const b of [...(isEntry ? [] : (input.backupIn ?? []))].sort((x, y) => x.rank - y.rank)) {
    const base = linkInbound(b.leg);
    inbounds.push({ ...base, tag: backupInTag(b.rank), listen: b.leg.dualStack ? '::' : '0.0.0.0' });
  }

  /**
   * The ways out, one entry per DIRECTION whatever it takes to get there.
   *
   * Three shapes, and the rules above them cannot tell which they got:
   *   - one leg: the leg carries `out-d<tag>` itself, exactly as before, so a
   *     plain direction's config does not change for a feature it does not use;
   *   - several legs (a pool on the next step): each leg gets its own tag and
   *     `out-d<tag>` becomes the group that picks the fastest of them;
   *   - the Auto line: no leg of its own, `out-d0` is the group over every
   *     other direction's way out.
   */
  const legsByDirection = new Map<number, ChainLegOut[]>();
  for (const leg of input.out ?? []) {
    const list = legsByDirection.get(leg.tag) ?? [];
    list.push(leg);
    legsByDirection.set(leg.tag, list);
  }
  /** One leg out, one branch per CELL. Same switch as the inbound side, for the
   *  same reason: a new cell must not fall through into vless. */
  const egressIpv6 = input.egressIpv6 === true;
  let legDns = false;
  const renderLeg = (tag: string, leg: ChainLegOut): Json => {
    const rendered = renderLegCell(tag, leg);
    if (leg.via) return { ...rendered, bind_interface: leg.via };
    // A-111: over the internet, dialled over the family the next hop's rule
    // names. Inside a tunnel the leg dials an inner literal, nothing to pin.
    const family = dialFamilyOf(input.selfHost, leg.host);
    if (!family) return rendered;
    legDns = true;
    return { ...rendered, ...singboxDialFields(family) };
  };
  const renderLegCell = (tag: string, leg: ChainLegOut): Json => {
    switch (cellOf(leg.cred)) {
      case 'shadowsocks':
        return {
          ...ssOutbound(leg.tag, leg.host, leg.cred as Extract<LinkCred, { protocol: 'shadowsocks' }>, leg.serverPsk),
          tag,
        };
      case 'hy2':
        return {
          ...hy2Outbound(leg.tag, leg.host, leg.cred as Extract<LinkCred, { protocol: 'hy2' }>),
          tag,
        };
      case 'tuic':
        return {
          ...tuicOutbound(leg.tag, leg.host, leg.cred as Extract<LinkCred, { protocol: 'tuic' }>),
          tag,
        };
      case 'vless':
        return {
          ...vlessOutbound(leg.tag, leg.host, leg.cred as Extract<LinkCred, { protocol: 'vless' }>),
          tag,
        };
      default: {
        const cell: never = cellOf(leg.cred) as never;
        throw new Error(`chain: no outbound renderer for link cell ${String(cell)}`);
      }
    }
  };

  const directionsWithLegs: number[] = [];
  /** 23.3: the directions whose way out is a group holding a backup link. */
  const backupGroups: number[] = [];
  for (const [tag, allLegs] of [...legsByDirection.entries()].sort((a, b) => a[0] - b[0])) {
    directionsWithLegs.push(tag);
    const legs = allLegs.filter((l) => !l.backup);
    const backups = allLegs
      .filter((l) => l.backup)
      .sort((a, b) => a.backup!.rank - b.backup!.rank || a.backup!.of - b.backup!.of);
    if (backups.length > 0) {
      // 23.3: every primary under its pool name (a single one too) and every
      // backup beside it, all under ONE group that is `out-d<tag>`, so the
      // rules that name it do not change. No `direct` among the members: a
      // group that failed over to it would leave from this node's own country.
      backupGroups.push(tag);
      const primaryTags = legs.map((_, i) => poolLegTag(tag, i));
      legs.forEach((leg, i) => outbounds.push(renderLeg(primaryTags[i]!, leg)));
      const backupTags = backups.map((b) => backupLegTag(tag, b.backup!.of, b.backup!.rank));
      backups.forEach((leg, i) => outbounds.push(renderLeg(backupTags[i]!, leg)));
      // 23.8: the members of the selector by rank. A rank with one leg is that
      // leg; a pool's rank is a urltest of its legs (nested, the usual interval
      // and the backup tolerance, no interrupt: the selector holds that).
      const members: string[] = [];
      const rankMember = (rank: number, legTags: string[]): void => {
        if (legTags.length === 1) {
          members.push(legTags[0]!);
          return;
        }
        const t = `${outTag(tag)}-r${rank}`;
        outbounds.push(urltestOutbound(t, legTags, input.probe, true, false));
        members.push(t);
      };
      rankMember(0, primaryTags);
      const ranks = [...new Set(backups.map((b) => b.backup!.rank))].sort((x, y) => x - y);
      for (const r of ranks) {
        rankMember(r, backupTags.filter((_, i) => backups[i]!.backup!.rank === r));
      }
      outbounds.push(selectorOutbound(outTag(tag), members));
      continue;
    }
    if (legs.length === 1) {
      outbounds.push(renderLeg(outTag(tag), legs[0]!));
      continue;
    }
    const legTags = legs.map((_, i) => poolLegTag(tag, i));
    legs.forEach((leg, i) => outbounds.push(renderLeg(legTags[i]!, leg)));
    outbounds.push(urltestOutbound(outTag(tag), legTags, input.probe));
  }
  // Phase 10: a named outbound is a way out like a leg, one per direction and
  // never pooled, so Auto spans it with the rest. Only vless and socks reach
  // here (ARCH 26.09): the fastest way out must not turn out to be this node's
  // own country or a drop.
  for (const f of [...(input.foreign ?? [])].sort((a, b) => a.tag - b.tag)) {
    if (legsByDirection.has(f.tag)) continue;
    outbounds.push(foreignOutbound(f));
    directionsWithLegs.push(f.tag);
  }
  directionsWithLegs.sort((a, b) => a - b);

  // The Auto line, when the entry offers one. It spans the ways out rather than
  // the raw legs, so a pooled direction is entered through its own group and
  // the choice stays "fastest way out", not "fastest single node anywhere".
  const wantsAuto =
    input.role === 'entry' &&
    (input.directionTags ?? []).includes(AUTO_TAG) &&
    !legsByDirection.has(AUTO_TAG);
  if (wantsAuto && directionsWithLegs.length > 0) {
    outbounds.push(urltestOutbound(outTag(AUTO_TAG), directionsWithLegs.map(outTag), input.probe));
  }
  // The way out of the last hop, and the target of the policy's direct rules
  // everywhere else. No `block` and no `dns` outbound anywhere: those are the
  // legacy way of expressing what the actions above now say, and having both
  // is how a config comes to refuse traffic in two places with two answers.
  outbounds.push(
    egressIpv6
      ? { type: 'direct', tag: 'direct', domain_resolver: { server: LEG_DNS_TAG, strategy: 'prefer_ipv6' } }
      : { type: 'direct', tag: 'direct' },
  );

  // 21.1: a node policy rule into a way out this chain does not have is not
  // drawn: a rule to a tag nothing defines is a config sing-box refuses.
  if (entryNodePolicy) {
    const defined = new Set(outbounds.map((o) => o.tag));
    const known = (r: Json): boolean => {
      const t = r.outbound;
      return typeof t !== 'string' || !/^out-d\d+$/.test(t) || defined.has(t);
    };
    for (let i = rules.length - 1; i >= 0; i--) if (!known(rules[i]!)) rules.splice(i, 1);
  }

  if (input.role === 'entry') {
    for (const tag of input.directionTags ?? []) {
      // Asked of the OUTBOUNDS, not of the legs: the Auto line has no leg of
      // its own and still has a way out, and a rule pointing at a tag nothing
      // defines is a config sing-box refuses to load.
      const hasWayOut = outbounds.some((o) => o.tag === outTag(tag));
      if (!hasWayOut) continue;
      rules.push({ inbound: [socksTag(tag)], action: 'route', outbound: outTag(tag) });
    }
    // Every packet off the awg interface takes the Auto line: its user is a
    // key and cannot pick a way out, as a hysteria user cannot.
    if (tproxy && outbounds.some((o) => o.tag === outTag(AUTO_TAG))) {
      rules.push({ inbound: tproxyTags(tproxy), action: 'route', outbound: outTag(AUTO_TAG) });
    }
  } else if (
    input.role === 'transit' &&
    input.in &&
    input.in.cred.protocol !== 'vless' &&
    new Set([...(input.out ?? []).map((l) => l.tag), ...(input.foreign ?? []).map((f) => f.tag)]).size > 1
  ) {
    // A-102: a leg that carries no credential per direction, into a transit
    // with several ways out. The save refuses this shape now; one stored
    // before fails CLOSED here: route's default is the first outbound, which
    // is somebody else's country.
    rules.push({ network: ['tcp', 'udp'], action: 'reject', method: 'drop' });
  } else if (input.role === 'transit' && input.in?.cred.protocol === 'vless') {
    // A transit sees links, not users: which credential the traffic arrived on
    // is the only thing that says which way out it was headed for.
    for (const client of input.in.clients) {
      const leg =
        (input.out ?? []).find((l) => l.tag === client.tag) ??
        (input.foreign ?? []).find((f) => f.tag === client.tag);
      if (!leg) continue;
      rules.push({
        // ⚠ `auth_user`, the name the vless listener gives the arriving user.
        // It was `user`, which in sing-box is the SYSTEM user of a local
        // process (Linux only): it never matched, `check` accepted it, and
        // every direction left a transit through the first outbound, route's
        // default. Found by the live transit test of phase 10 (26.09): the
        // request for direction 2 came out of direction 1's server.
        auth_user: [chainLinkUser(client.tag)],
        action: 'route',
        outbound: outTag(client.tag),
      });
    }
  }

  if (input.role === 'transit') {
    const ways = new Set([...(input.out ?? []).map((l) => l.tag), ...(input.foreign ?? []).map((f) => f.tag)]);
    // 23.3: a backup link of a cell with no credential per direction, into a
    // transit with several ways out, is refused at save like the primary of
    // such a cell (A-102); one stored anyway fails closed on its own listener.
    const blind = (input.backupIn ?? []).filter((b) => b.leg.cred.protocol !== 'vless');
    if (ways.size > 1 && blind.length > 0 && input.in?.cred.protocol === 'vless') {
      rules.push({
        inbound: blind.map((b) => backupInTag(b.rank)),
        action: 'reject',
        method: 'drop',
      });
    }
  }

  // Only on an entry that has policies to read them. sing-box opens every
  // declared rule-set at start and refuses the config for a file it cannot
  // open, so a declaration nothing reads would be a way to fail for nothing.
  const ruleSets =
    (isEntry && policies.length > 0) ||
    (exitPolicy && exitPolicy.rules.length > 0) ||
    (entryNodePolicy && entryNodePolicy.rules.length > 0)
      ? (input.ruleSets ?? [])
      : [];
  // 23.3: a transit with one way out and no per-user rule takes its traffic
  // through route's default, the FIRST outbound, which with a backup group (or a
  // pool) is one of its legs and not the group. Named, so the group decides.
  const transitFinal =
    input.role === 'transit' &&
    !exitPolicy &&
    (backupGroups.length > 0 || (input.backupIn ?? []).length > 0) &&
    directionsWithLegs.length === 1
      ? directionsWithLegs[0]
      : undefined;
  return {
    log: { level: 'warn' },
    // The resolver a pinned leg names (dial-family.ts): the system's, as an
    // unpinned leg uses, with only the family narrowed.
    ...(legDns || egressIpv6 ? { dns: { servers: [{ type: 'local', tag: LEG_DNS_TAG }] } } : {}),
    inbounds,
    outbounds,
    ...(exitPolicy?.warp || entryNodePolicy?.warp
      ? { endpoints: [warpEndpoint((exitPolicy?.warp ?? entryNodePolicy?.warp)!)] }
      : {}),
    route: {
      rules,
      // Named, not left to the engine, once the exit has a policy: with an
      // endpoint beside the outbounds, "the first outbound" is one reading
      // away from being WARP for everything the policy does not name.
      ...(exitPolicy
        ? { final: 'direct' }
        : transitFinal !== undefined
          ? { final: outTag(transitFinal) }
          : {}),
      ...(ruleSets.length > 0
        ? { rule_set: ruleSets.map((r) => ({ type: 'local', tag: r.tag, format: 'source', path: r.path })) }
        : {}),
    },
    // 23.3: the clash_api only where a group holds a backup link, so the agent
    // can ask which member is chosen and how the probes went. Loopback, with a
    // secret derived from the node's chain secret.
    ...(backupGroups.length > 0 && input.clashSecret
      ? {
          experimental: {
            clash_api: {
              external_controller: `127.0.0.1:${CHAIN_CLASH_API_PORT}`,
              secret: input.clashSecret,
            },
          },
        }
      : {}),
  };
}

/** The link port a receiving step listens on. Re-exported so a caller building
 *  a chain input does not have to import two modules to know one number. */
export { LINK_PORT_BASE };
