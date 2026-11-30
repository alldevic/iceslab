import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderChainConfig, type ChainRenderInput } from './chain.config.js';
import { chainNodePolicyOf, chainPoliciesOf, type ChainNodePolicyRule } from './chain-policy.js';
import { LINK_PORT_BASE } from './cascade.config.js';

/**
 * 21.1 (customer answer 1): the node policy of an ENTRY whose users arrive from
 * a core other than xray is drawn in the entry's chain, as an exit's is. The
 * Russian addresses of a hysteria / sing-box / WireGuard-family user then leave
 * the entry directly, the rest goes through the exit, as the old fork's bridges
 * did. Without xray in the list the rules take every connection; with it they
 * are bound to the non-xray hand-offs (`h<o>` and the tproxy listener), so what
 * xray's own policy already sorted is not sorted twice.
 *
 * The shape is asserted, and the engine is asked (`sing-box check`, the binary
 * the stand pins) about both drawings, rule-sets and the WARP endpoint included.
 */
const SINGBOX_BIN =
  process.env.SINGBOX_BIN ?? ['/usr/local/bin/sing-box', '/usr/bin/sing-box'].find((p) => existsSync(p)) ?? '';

const FIXTURE_SOCKS_PASSWORD = 'chain-socks-fixture-password-0000';
/** base64 of the 32 bytes "iceslab-warp-fixture-key-0000000" (allowed by value in .gitleaks.toml). */
const FIXTURE_WARP_KEY = Buffer.from('iceslab-warp-fixture-key-0000000').toString('base64');

const NODE_POLICY: ChainNodePolicyRule[] = [
  { match: { domain: ['geosite:category-ads-all'] }, action: { kind: 'block' } },
  { match: { domain: ['domain:ru.m211.test'] }, action: { kind: 'direct' } },
  { match: { ip: ['198.51.100.0/24', 'geoip:ru'] }, action: { kind: 'direct' } },
  { match: { domain: ['domain:cloudflare.com'] }, action: { kind: 'warp' } },
  { match: { domain: ['domain:pinned.example'] }, action: { kind: 'cascade', exit: 'link-out-d1-0' } },
  // Names a direction this chain has no way out for: not drawn.
  { match: { domain: ['domain:nowhere.example'] }, action: { kind: 'cascade', exit: 'link-out-d9-0' } },
];

const CASCADE_OUT = new Map([
  ['link-out-d1-0', 'out-d1'],
  ['link-out-d2-0', 'out-d2'],
]);

const cred = { protocol: 'vless', port: LINK_PORT_BASE, uuid: '00000000-0000-4000-8000-000000000002' } as const;

type Json = Record<string, unknown>;

function entryInput(over: Partial<ChainRenderInput> = {}, mixed = false): ChainRenderInput {
  const { rules, ruleSets } = chainNodePolicyOf(NODE_POLICY, CASCADE_OUT);
  const route = chainPoliciesOf([{ ordinal: 1, directDomains: ['domain:route.example'], blockDomains: [] }]);
  return {
    role: 'entry',
    socksPassword: FIXTURE_SOCKS_PASSWORD,
    directionTags: [0, 1],
    out: [
      {
        tag: 1,
        host: '192.0.2.10',
        cred: { ...cred, reality: { privateKey: 'k'.repeat(43), publicKey: 'p'.repeat(43), shortId: '0123abcd', serverName: 'www.apple.com', dest: 'www.apple.com:443' } },
      },
    ],
    policies: route.policies,
    tproxy: { ordinal: 0 },
    entryNodePolicy: {
      rules,
      warp: { privateKey: FIXTURE_WARP_KEY, address: ['172.16.0.2/32'], reserved: [1, 2, 3] },
      ...(mixed ? { bound: true } : {}),
    },
    ...(mixed ? { handoffUser: { name: 'h1', ordinal: 1 } } : {}),
    ruleSets: [...ruleSets, ...route.ruleSets].map((r) => ({ tag: r.tag, path: r.path })),
    ...over,
  };
}

const rulesOf = (cfg: Json): Json[] => (cfg.route as { rules: Json[] }).rules;

describe('the entry chain with the node policy', () => {
  it('draws every rule for every connection when xray is not among the protocols', () => {
    const cfg = renderChainConfig(entryInput()) as Json;
    const rules = rulesOf(cfg);
    // The protections first, then the node policy, then the route policies.
    expect(rules.slice(0, 4).map((r) => r.action)).toEqual(['sniff', 'hijack-dns', 'reject', 'reject']);
    const policy = rules.slice(4, rules.findIndex((r) => (r.auth_user as string[] | undefined)?.[0] === 'p1'));
    expect(policy).toEqual(chainNodePolicyOf(NODE_POLICY, CASCADE_OUT).rules.filter((r) => r.outbound !== 'out-d2'));
    // Not bound to anybody: no auth_user, no inbound.
    for (const r of policy) {
      expect(r.auth_user).toBeUndefined();
      expect(r.inbound).toBeUndefined();
    }
    // A cascade rule goes to the chain's own way out.
    expect(policy).toContainEqual({
      domain: ['pinned.example'],
      domain_suffix: ['.pinned.example'],
      action: 'route',
      outbound: 'out-d1',
    });
    // The one into a direction this chain does not have is not drawn.
    expect(JSON.stringify(policy)).not.toContain('nowhere.example');
    // The ways out of the entry still follow.
    expect(rules.at(-1)).toEqual({ inbound: ['in-tproxy'], action: 'route', outbound: 'out-d0' });
    expect((cfg.endpoints as Json[])[0]?.tag).toBe('warp');
  });

  it('skips a cascade rule whose way out the chain lacks even when the caller let it through', () => {
    const input = entryInput();
    input.entryNodePolicy!.rules.push({ domain: ['late.example'], action: 'route', outbound: 'out-d7' });
    const cfg = renderChainConfig(input) as Json;
    expect(JSON.stringify(rulesOf(cfg))).not.toContain('late.example');
  });

  it('binds the rules to the non-xray hand-offs when xray is among the protocols', () => {
    const cfg = renderChainConfig(entryInput({}, true)) as Json;
    const rules = rulesOf(cfg);
    const drawn = chainNodePolicyOf(NODE_POLICY, CASCADE_OUT).rules.filter((r) => r.outbound !== 'out-d2').length;
    // Two passes over the same rules, one per gate: the socks user, then the tproxy listener.
    const gated = rules.slice(4, 4 + 2 * drawn);
    expect(gated.slice(0, drawn).every((r) => JSON.stringify(r.auth_user) === '["h1"]')).toBe(true);
    expect(gated.slice(drawn).every((r) => JSON.stringify(r.inbound) === '["in-tproxy"]')).toBe(true);
    // Nothing of the node policy is left bare.
    expect(rules.slice(4, 4 + 2 * drawn).some((r) => r.auth_user === undefined && r.inbound === undefined)).toBe(false);
    // The socks listeners know the user, and the route policy of its ordinal covers it.
    const socks = (cfg.inbounds as Json[]).find((i) => i.type === 'socks')!;
    expect((socks.users as { username: string }[]).map((u) => u.username)).toEqual(['p0', 'p1', 'h1']);
    const routePolicy = rules.find((r) => (r.auth_user as string[] | undefined)?.includes('p1'));
    expect(routePolicy!.auth_user).toEqual(['p1', 'h1']);
  });

  it('gates a logical rule from the inside', () => {
    const input = entryInput({}, true);
    const logical = chainNodePolicyOf(
      [{ match: { domain: ['full:a.example'], ip: ['geoip:ru'] }, action: { kind: 'direct' } }],
      CASCADE_OUT,
    );
    input.entryNodePolicy = { rules: logical.rules, bound: true };
    input.ruleSets = logical.ruleSets.map((r) => ({ tag: r.tag, path: r.path }));
    const rules = rulesOf(renderChainConfig(input) as Json);
    const gated = rules.filter((r) => r.type === 'logical');
    expect(gated).toHaveLength(2);
    expect((gated[0]!.rules as Json[])[0]).toEqual({ auth_user: ['h1'] });
    expect((gated[1]!.rules as Json[])[0]).toEqual({ inbound: ['in-tproxy'] });
  });

  it('is byte for byte the chain of before without a policy', () => {
    const plain = { ...entryInput(), entryNodePolicy: undefined, handoffUser: undefined } as ChainRenderInput;
    delete plain.entryNodePolicy;
    delete plain.handoffUser;
    const cfg = renderChainConfig(plain) as Json;
    expect(cfg.endpoints).toBeUndefined();
    // The protections, the route policy of ordinal 1, then the three ways out (Auto, d1, tproxy).
    expect(rulesOf(cfg).map((r) => r.action)).toEqual(['sniff', 'hijack-dns', 'reject', 'reject', 'route', 'route', 'route', 'route']);
    expect(JSON.stringify(cfg)).not.toContain('ru.m211.test');
  });

  it.skipIf(!SINGBOX_BIN)('is a config sing-box will load, in both drawings', () => {
    for (const mixed of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'iceslab-entry-policy-'));
      const input = entryInput({ tproxy: { ordinal: 0, ipv6: true } }, mixed);
      for (const rs of input.ruleSets ?? []) {
        const file = join(dir, rs.path.split('/').pop()!);
        writeFileSync(file, JSON.stringify({ version: 2, rules: [] }));
        rs.path = file;
      }
      const file = join(dir, 'config.json');
      writeFileSync(file, JSON.stringify(renderChainConfig(input), null, 2));
      try {
        execFileSync(SINGBOX_BIN, ['check', '-c', file], { encoding: 'utf8' });
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string };
        throw new Error(`mixed=${mixed}: ${e.stdout ?? ''}${e.stderr ?? ''}`, { cause: err });
      }
    }
  });
});
