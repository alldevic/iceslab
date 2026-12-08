import type { LinkCred } from './cascade.config.js';

/**
 * A node that several senders dial on one step (a pool on the previous step)
 * has ONE listener for the step, so every sender must pin the one certificate
 * that listener presents, salt it with the one obfs password it takes, and
 * authenticate as one of its users.
 *
 * Each leg is minted with a credential of its own, TLS pair and salt included,
 * and the stored rows stay as they are (a leg that works is never reissued).
 * The receiving side is the FIRST incoming leg (the topology read orders the
 * rows by direction, sender, receiver, so both ends pick the same one): its
 * pair and salt are the node's, and every other sender's outbound is rendered
 * against them. Both ends derive this from the same rows, so nothing is stored
 * and a cascade with one sender per receiver renders exactly as it always did
 * (`sharedReceiver` answers null for it).
 */
export interface SharedReceiver {
  /** The leg whose TLS pair, salt (hy2) and server key (shadowsocks) the node uses. */
  first: LinkCred;
  /** One entry per distinct user, in row order. Never fewer than two. */
  users: { tag: number; cred: LinkCred }[];
}

type Row = { toNodeId: string; directionTag: number; cred: LinkCred };

/** What tells one user from another on the listener of a cell. */
function userKey(c: LinkCred): string | null {
  switch (c.protocol) {
    case 'hy2':
      return c.authPassword;
    case 'tuic':
      return c.uuid;
    case 'shadowsocks':
      return c.psk;
    default:
      // vless already carries a user per leg and shares the node's REALITY pair.
      return null;
  }
}

export function sharedReceiver(links: readonly Row[], toNodeId: string): SharedReceiver | null {
  const incoming = links.filter((l) => l.toNodeId === toNodeId);
  const first = incoming[0]?.cred;
  if (!first || userKey(first) === null) return null;
  const seen = new Set<string>();
  const users: SharedReceiver['users'] = [];
  for (const l of incoming) {
    if (l.cred.protocol !== first.protocol) continue;
    const key = userKey(l.cred);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    users.push({ tag: l.directionTag, cred: l.cred });
  }
  return users.length > 1 ? { first, users } : null;
}

/**
 * A sender's credential as it dials a shared receiver: its own user, the
 * node's TLS pair and salt. For shadowsocks the password becomes the 2022
 * multi-user form `<server key>:<user key>`, carried apart from the cred.
 */
export function dialAsSharedUser(
  cred: LinkCred,
  shared: SharedReceiver,
): { cred: LinkCred; serverPsk?: string } {
  const f = shared.first;
  if (cred.protocol !== f.protocol) return { cred };
  if (cred.protocol === 'hy2' && f.protocol === 'hy2') {
    return { cred: { ...cred, obfsPassword: f.obfsPassword, tls: f.tls } };
  }
  if (cred.protocol === 'tuic' && f.protocol === 'tuic') {
    // The name travels with the pair it is in the certificate of (24.6).
    const dial: typeof cred = { ...cred, tls: f.tls };
    if (f.sni) dial.sni = f.sni;
    else delete dial.sni;
    return { cred: dial };
  }
  if (cred.protocol === 'shadowsocks' && f.protocol === 'shadowsocks') {
    return { cred, serverPsk: f.psk };
  }
  return { cred };
}
