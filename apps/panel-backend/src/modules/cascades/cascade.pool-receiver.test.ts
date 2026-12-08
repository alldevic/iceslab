import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { getChainForNode } from './cascade.service.js';
import { LINK_PORT_BASE, newLinkCred, type LinkCred, type LinkProtocol } from './cascade.config.js';

/**
 * 23.2: a node that several senders dial (a pool at the previous step) has one
 * listener, and every sender has to be able to authenticate against it.
 *
 * Every leg is minted with a credential of its own. The listener used to take
 * the FIRST leg's alone, so the second sender of a pool was refused while both
 * configs loaded and `check` passed on both ends. The listener now takes one
 * user per sender, the receiving node presents one TLS pair and salt, and each
 * sender pins and salts against THAT pair, so nothing is stored differently.
 */
const SINGBOX_BIN =
  process.env.SINGBOX_BIN ??
  ['/usr/local/bin/sing-box', '/usr/bin/sing-box'].find((p) => existsSync(p)) ??
  '';

let entryA: string;
let entryB: string;
let exit: string;

async function node(name: string): Promise<string> {
  const n = await prisma.node.create({
    data: {
      name,
      address: `${name}.example.com:1337`,
      protocol: 'xray',
      countryCode: 'NL',
      heartbeatSecret: randomBytes(32),
    },
    select: { id: true },
  });
  return n.id;
}

/** The receiver takes the leg of the sender that sorts first (rows are read ordered by node id). */
const firstOf = <T,>(pair: [T, T]): [[string, T], [string, T]] => {
  const rows: [string, T][] = [[entryA, pair[0]], [entryB, pair[1]]];
  return rows.sort((x, y) => (x[0] < y[0] ? -1 : 1)) as [[string, T], [string, T]];
};

/** A pool of two entries, one direction, one leg per entry into the exit. */
async function pool(creds: LinkCred[]): Promise<void> {
  const c = await prisma.cascade.create({
    data: { name: 'pool', enabled: true, mode: 'chain' },
    select: { id: true },
  });
  await prisma.cascadePosition.create({
    data: { cascadeId: c.id, position: 0, nodes: { create: [entryA, entryB].map((nodeId) => ({ nodeId })) } },
  });
  await prisma.cascadeDirection.create({
    data: { cascadeId: c.id, tag: 1, nodes: { create: [{ nodeId: exit }] } },
  });
  for (const [i, cred] of creds.entries()) {
    await prisma.cascadeLink.create({
      data: {
        cascadeId: c.id,
        fromNodeId: i === 0 ? entryA : entryB,
        toNodeId: exit,
        directionTag: 1,
        protocol: cred.protocol,
        config: cred as never,
        port: cred.port,
      },
    });
  }
}

interface Ep {
  type: string;
  tag: string;
  password?: string;
  uuid?: string;
  users?: { password?: string; uuid?: string; name?: string }[];
  tls: { certificate: string[] };
  obfs?: { password: string };
}
type Cfg = { inbounds: Ep[]; outbounds: Ep[] };

async function chainOf(nodeId: string): Promise<Cfg> {
  const chain = await getChainForNode(nodeId);
  expect(chain).not.toBeNull();
  return chain!.config as Cfg;
}

function check(config: unknown): void {
  const dir = mkdtempSync(join(tmpdir(), 'iceslab-pool-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(config, null, 2));
  try {
    execFileSync(SINGBOX_BIN, ['check', '-c', file], { encoding: 'utf8' });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`sing-box check refused the config: ${e.stdout ?? ''}${e.stderr ?? ''}`, { cause: err });
  }
}

const cellsOf = async (cell: LinkProtocol): Promise<LinkCred[]> => [
  await newLinkCred(cell, LINK_PORT_BASE),
  await newLinkCred(cell, LINK_PORT_BASE),
];

beforeEach(async () => {
  await cleanDatabase();
  entryA = await node('ru-01');
  entryB = await node('ru-02');
  exit = await node('nl-01');
});

afterAll(async () => {
  await prisma.$disconnect();
  await closeRedis();
});

describe('a pool of senders into one node (23.2)', () => {
  it('hy2: both senders are users of the listener and pin its one certificate and salt', async () => {
    const [a, b] = (await cellsOf('hy2')) as Extract<LinkCred, { protocol: 'hy2' }>[];
    await pool([a!, b!]);
    const [first, second] = firstOf([a!, b!]);

    const inbound = (await chainOf(exit)).inbounds.find((i) => i.tag === 'link-in')!;
    expect(inbound.users!.map((u) => u.password)).toEqual([first[1].authPassword, second[1].authPassword]);
    // The node's pair and salt are the first leg's.
    expect(inbound.tls.certificate).toEqual(first[1].tls.certPem.trim().split('\n'));
    expect(inbound.obfs!.password).toBe(first[1].obfsPassword);
    for (const [id, own] of [first, second]) {
      const cfg = await chainOf(id);
      const out = cfg.outbounds.find((o) => o.type === 'hysteria2')!;
      expect(out.password).toBe(own.authPassword);
      expect(out.tls.certificate).toEqual(inbound.tls.certificate);
      expect(out.obfs!.password).toBe(inbound.obfs!.password);
      if (SINGBOX_BIN) check(cfg);
    }
    if (SINGBOX_BIN) check(await chainOf(exit));
  });

  it('tuic: both senders are users of the listener and pin its one certificate', async () => {
    const [a, b] = (await cellsOf('tuic')) as Extract<LinkCred, { protocol: 'tuic' }>[];
    await pool([a!, b!]);
    const [first, second] = firstOf([a!, b!]);

    const inbound = (await chainOf(exit)).inbounds.find((i) => i.tag === 'link-in')!;
    expect(inbound.users!.map((u) => u.uuid)).toEqual([first[1].uuid, second[1].uuid]);
    expect(inbound.tls.certificate).toEqual(first[1].tls.certPem.trim().split('\n'));
    for (const [id, own] of [first, second]) {
      const cfg = await chainOf(id);
      const out = cfg.outbounds.find((o) => o.type === 'tuic')!;
      expect(out.uuid).toBe(own.uuid);
      expect(out.password).toBe(own.password);
      expect(out.tls.certificate).toEqual(inbound.tls.certificate);
      if (SINGBOX_BIN) check(cfg);
    }
    if (SINGBOX_BIN) check(await chainOf(exit));
  });

  it('shadowsocks: SS2022 multi-user, each sender dials as <server key>:<its key>', async () => {
    const [a, b] = (await cellsOf('shadowsocks')) as Extract<LinkCred, { protocol: 'shadowsocks' }>[];
    await pool([a!, b!]);
    const [first, second] = firstOf([a!, b!]);

    const inbound = (await chainOf(exit)).inbounds.find((i) => i.tag === 'link-in')!;
    expect(inbound.password).toBe(first[1].psk);
    expect(inbound.users!.map((u) => u.password)).toEqual([first[1].psk, second[1].psk]);
    for (const [id, own] of [first, second]) {
      const cfg = await chainOf(id);
      const out = cfg.outbounds.find((o) => o.type === 'shadowsocks')!;
      expect(out.password).toBe(`${first[1].psk}:${own.psk}`);
      if (SINGBOX_BIN) check(cfg);
    }
    if (SINGBOX_BIN) check(await chainOf(exit));
  });

  it('one sender renders as it always did: no users array beyond the one, no composite key', async () => {
    for (const cell of ['hy2', 'tuic', 'shadowsocks'] as const) {
      await cleanDatabase();
      entryA = await node('ru-01');
      entryB = await node('ru-02');
      exit = await node('nl-01');
      const [a] = await cellsOf(cell);
      // One leg only: the second entry of the pool has none to render.
      await pool([a!]);
      const inbound = (await chainOf(exit)).inbounds.find((i) => i.tag === 'link-in')!;
      if (cell === 'shadowsocks') {
        expect(inbound.users).toBeUndefined();
        const out = (await chainOf(entryA)).outbounds.find((o) => o.type === 'shadowsocks')!;
        expect(out.password).toBe((a as Extract<LinkCred, { protocol: 'shadowsocks' }>).psk);
      } else {
        expect(inbound.users).toHaveLength(1);
        expect(inbound.users![0]!.name).toBeUndefined();
      }
    }
  });
});
