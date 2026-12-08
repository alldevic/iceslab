import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import 'reflect-metadata';
import * as x509 from '@peculiar/x509';
import {
  generateTopologyLinks,
  newLinkCred,
  parseLinkCred,
  serializeLinkCred,
  topologyLinkKey,
  type LinkCred,
} from './cascade.config.js';
import { renderChainConfig } from './chain.config.js';
import { dialAsSharedUser, sharedReceiver } from './link-receivers.js';
import { LINK_TLS_SERVER_NAME, pemLines } from './link-tls.js';

/**
 * 24.6: a NEW tuic link sends a plausible SNI and ALPN h3; a tuic link stored
 * before renders byte for byte as it always did, after parse, after a save that
 * keeps it, and after a panel update (23.1: a save does not change a live link).
 */
type Tuic = Extract<LinkCred, { protocol: 'tuic' }>;
const DIR = join(dirname(fileURLToPath(import.meta.url)), '__testdata__');
const TLS = {
  certPem: readFileSync(join(DIR, 'link-fixture-cert.pem'), 'utf8'),
  keyPem: readFileSync(join(DIR, 'link-fixture-key.pem'), 'utf8'),
};

/** A row exactly as 24.5 and earlier wrote it: no `sni`. */
const STORED_ROW = {
  protocol: 'tuic',
  port: 24000,
  uuid: '00000000-0000-4000-8000-000000000002',
  password: 'tuic-fixture-pass-not-a-secret',
  congestion: 'bbr',
  tls: { certPem: TLS.certPem, keyPem: TLS.keyPem },
};

const entryOf = (cred: LinkCred) =>
  renderChainConfig({ role: 'entry', socksPassword: 'p', directionTags: [1], out: [{ tag: 1, host: 'h.example.com', cred }] });
const exitOf = (cred: LinkCred) =>
  renderChainConfig({ role: 'exit', socksPassword: 'p', in: { cred, clients: [{ tag: 1 }] } });

describe('a stored tuic link (no sni)', () => {
  it('renders both ends exactly as before: link.iceslab.local, no ALPN, same key order', () => {
    const cred = parseLinkCred(STORED_ROW)!;
    expect(cred).not.toHaveProperty('sni');
    const out = (entryOf(cred) as { outbounds: { type: string }[] }).outbounds.find((o) => o.type === 'tuic')!;
    expect(JSON.stringify(out)).toBe(
      JSON.stringify({
        type: 'tuic',
        tag: 'out-d1',
        server: 'h.example.com',
        server_port: 24000,
        uuid: STORED_ROW.uuid,
        password: STORED_ROW.password,
        congestion_control: 'bbr',
        tls: {
          enabled: true,
          insecure: false,
          server_name: 'link.iceslab.local',
          certificate: pemLines(TLS.certPem),
        },
      }),
    );
    const inb = (exitOf(cred) as { inbounds: { type: string }[] }).inbounds.find((o) => o.type === 'tuic')!;
    expect(JSON.stringify(inb)).toBe(
      JSON.stringify({
        type: 'tuic',
        tag: 'link-in',
        listen: '0.0.0.0',
        listen_port: 24000,
        users: [{ uuid: STORED_ROW.uuid, password: STORED_ROW.password }],
        congestion_control: 'bbr',
        tls: {
          enabled: true,
          server_name: 'link.iceslab.local',
          certificate: pemLines(TLS.certPem),
          key: pemLines(TLS.keyPem),
        },
      }),
    );
  });

  it('is written back without the field, and the round trip is the same row', () => {
    expect(serializeLinkCred(parseLinkCred(STORED_ROW)!)).toEqual(STORED_ROW);
  });

  it('a save that keeps the leg (same cell and port) does not add the name', async () => {
    const stored = parseLinkCred(STORED_ROW)!;
    const existing = new Map([[topologyLinkKey('n-entry', 'n-nl', 1), stored]]);
    const links = await generateTopologyLinks(
      [{ nodeIds: ['n-entry'], linkProtocol: 'tuic' }],
      [{ tag: 1, nodeIds: ['n-nl'], linkProtocol: 'tuic' }],
      existing,
      { serverName: 'www.samsung.com' },
    );
    const cred = links[0]!.cred as Tuic;
    expect(serializeLinkCred(cred)).toEqual({ ...STORED_ROW, port: cred.port });
    expect(cred).not.toHaveProperty('sni');
    expect(cred.tls).toEqual(TLS);
  });

  it('a congestion change on the stored leg still leaves the name out', async () => {
    const stored = parseLinkCred(STORED_ROW)!;
    const existing = new Map([[topologyLinkKey('n-entry', 'n-nl', 1), stored]]);
    const links = await generateTopologyLinks(
      [{ nodeIds: ['n-entry'], linkProtocol: 'tuic' }],
      [{ tag: 1, nodeIds: ['n-nl'], linkProtocol: 'tuic', linkParams: { congestion: 'cubic' } }],
      existing,
    );
    expect(links[0]!.cred).not.toHaveProperty('sni');
  });
});

describe('a new tuic link', () => {
  it('names the cascade camouflage target, with ALPN h3, on both ends', async () => {
    const cred = (await newLinkCred('tuic', 24005, 'bbr', { serverName: 'www.samsung.com' })) as Tuic;
    expect(cred.sni).toBe('www.samsung.com');
    const out = (entryOf(cred) as { outbounds: { type: string; tls?: unknown }[] }).outbounds.find((o) => o.type === 'tuic')!;
    expect(out.tls).toMatchObject({ server_name: 'www.samsung.com', alpn: ['h3'], insecure: false });
    const inb = (exitOf(cred) as { inbounds: { type: string; tls?: unknown }[] }).inbounds.find((o) => o.type === 'tuic')!;
    expect(inb.tls).toMatchObject({ server_name: 'www.samsung.com', alpn: ['h3'] });
  });

  it('defaults to the default camouflage name, never the link.iceslab.local constant', async () => {
    const cred = (await newLinkCred('tuic', 24005)) as Tuic;
    expect(cred.sni).toBe('www.apple.com');
    expect(cred.sni).not.toBe(LINK_TLS_SERVER_NAME);
  });

  it('carries that name as the SAN of the pinned certificate', async () => {
    const cred = (await newLinkCred('tuic', 24005, 'bbr', { serverName: 'www.samsung.com' })) as Tuic;
    const cert = new x509.X509Certificate(cred.tls.certPem);
    const san = cert.getExtension(x509.SubjectAlternativeNameExtension)!;
    expect(san.names.items.map((n) => n.value)).toEqual(['www.samsung.com']);
  });

  it('survives storage field for field', async () => {
    const cred = await newLinkCred('tuic', 24005, 'bbr', { serverName: 'www.samsung.com' });
    expect(parseLinkCred(serializeLinkCred(cred))).toEqual(cred);
  });

  it('leaves hy2 and the other cells alone', async () => {
    for (const cell of ['hy2', 'vless', 'shadowsocks'] as const) {
      expect(await newLinkCred(cell, 24005, 'bbr', { serverName: 'www.samsung.com' })).not.toHaveProperty('sni');
    }
  });

  it('a minted leg takes the name; a recreated one (port moved) too, a kept one not', async () => {
    const stored = parseLinkCred({ ...STORED_ROW, port: 24099 })!; // another port: not the leg a save would keep
    const existing = new Map([[topologyLinkKey('n-entry', 'n-nl', 1), stored]]);
    const links = await generateTopologyLinks(
      [{ nodeIds: ['n-entry'], linkProtocol: 'tuic' }],
      [{ tag: 1, nodeIds: ['n-nl'], linkProtocol: 'tuic' }],
      existing,
      { serverName: 'www.samsung.com' },
    );
    expect((links[0]!.cred as Tuic).sni).toBe('www.samsung.com');
  });

  it('a sender dialling a shared receiver wears the receiver name, or none if it is a stored one', async () => {
    const fresh = (await newLinkCred('tuic', 24005, 'bbr', { serverName: 'www.samsung.com' })) as Tuic;
    const old = parseLinkCred(STORED_ROW) as Tuic;
    const second = { ...old, uuid: 'u2' };
    const rows = [
      { toNodeId: 'n', directionTag: 1, cred: old as LinkCred },
      { toNodeId: 'n', directionTag: 2, cred: second as LinkCred },
    ];
    const shared = sharedReceiver(rows, 'n')!;
    // a fresh sender into an old receiver renders as the receiver does
    expect(dialAsSharedUser(fresh, shared).cred).not.toHaveProperty('sni');
    const freshShared = sharedReceiver([{ ...rows[0]!, cred: fresh }, { ...rows[1]!, cred: { ...fresh, uuid: 'u2' } }], 'n')!;
    expect((dialAsSharedUser(old, freshShared).cred as Tuic).sni).toBe('www.samsung.com');
  });
});
