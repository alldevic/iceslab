import { LINK_PORT_BASE } from './cascade.config.js';
import type { ChainRenderInput } from './chain.config.js';

/**
 * The production shape of the chain (25.4), as the panel feeds the renderer: two nodes, s1 the entry and s2 the exit,
 * ONE direction d1 (so the Auto line `out-d0` is a urltest over `[out-d1]`), a vless + REALITY link on 24000 whose
 * camouflage is the stored `www.cloudflare.com`, no backup link, no probe settings, no policies.
 *
 * Every key, uuid and password is fixed text, so a render is the same bytes every time. Shared by the test that
 * compares with the files taken from 51fc3d9c and by the throwaway script that took them there.
 */
const REALITY = {
  privateKey: 'k'.repeat(43),
  publicKey: 'p'.repeat(43),
  shortId: '0123abcd',
  serverName: 'www.cloudflare.com',
  dest: 'www.cloudflare.com:443',
};

const SOCKS_PASSWORD = 'chain-socks-fixture-password-0000';
const UUID = '00000000-0000-4000-8000-000000000001';
const CRED = { protocol: 'vless' as const, port: LINK_PORT_BASE, uuid: UUID, reality: REALITY };

export const prodEntryInput: ChainRenderInput = {
  role: 'entry',
  socksPassword: SOCKS_PASSWORD,
  directionTags: [0, 1],
  out: [{ tag: 1, host: 's2.example.com', cred: CRED }],
  selfHost: 's1.example.com',
};

export const prodExitInput: ChainRenderInput = {
  role: 'exit',
  socksPassword: SOCKS_PASSWORD,
  in: { cred: CRED, clients: [{ tag: 1, uuid: UUID }] },
  selfHost: 's2.example.com',
};
