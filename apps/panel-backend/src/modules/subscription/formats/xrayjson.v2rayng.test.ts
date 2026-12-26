import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { buildXrayJsonArray } from './xrayjson.js';
import type { SubscriptionEndpoint } from '../subscription.formats.js';
import { readFrame } from '../subscription.frames.js';
import { V2RAYNG_TEMPLATE_BODY } from '../../subscription-templates/templates.defaults.js';

/**
 * m31.3: the document the v2rayNG template gives, on real cores. v2rayNG asks
 * the SOCKS inbound for an IP address, so only sniffing can tell a domain of the
 * direct list apart. Loopback only: the client's `direct` outbound and the
 * server's way out are redirected to two sinks, and the sink that gets the
 * ClientHello says which way the connection went.
 */

const XRAY_BIN = process.env.XRAY_BIN ?? '';
const XRAY_NEXT_BIN = process.env.XRAY_NEXT_BIN ?? '';

const UUID = '11111111-1111-4111-8111-111111111111';
const DIRECT_DOMAIN = 'bank.example';
// TEST-NET-3: what is dialled never leaves, both ways out are redirected.
const DESTINATION = [203, 0, 113, 5];

type Way = 'direct' | 'tunnel';
type Doc = {
  inbounds: { protocol: string; port: number; sniffing?: unknown }[];
  outbounds: { tag: string; settings?: unknown }[];
};

const listening = (server: Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));

async function freePort(): Promise<number> {
  const s = createServer();
  const port = await listening(s);
  await new Promise((resolve) => s.close(resolve));
  return port;
}

/** Waits until something accepts on the port: the core has started. */
async function accepting(port: number, child: ChildProcess, said: () => string): Promise<void> {
  for (let i = 0; i < 200 && child.exitCode === null; i++) {
    const up = await new Promise<boolean>((resolve) => {
      const s = connect(port, '127.0.0.1', () => {
        s.destroy();
        resolve(true);
      }).on('error', () => resolve(false));
    });
    if (up) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`xray is not listening on ${port}: ${said().slice(-600)}`);
}

/** CONNECT to the destination by address (ATYP 1), as hev-tunnel does. */
function socksTo(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => s.write(Buffer.from([5, 1, 0])));
    let got = Buffer.alloc(0);
    let greeted = false;
    const onData = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (!greeted && got.length >= 2) {
        greeted = true;
        got = got.subarray(2);
        s.write(Buffer.from([5, 1, 0, 1, ...DESTINATION, 443 >> 8, 443 & 0xff]));
      }
      if (greeted && got.length >= 10) {
        s.off('data', onData);
        if (got[1] === 0) resolve(s);
        else reject(new Error(`socks answered ${got[1]}`));
      }
    };
    s.on('data', onData).on('error', reject);
  });
}

describe.skipIf(!XRAY_BIN && !XRAY_NEXT_BIN)('the v2rayNG template on a core, the destination given as an address', () => {
  let dir = '';
  const sinks: Server[] = [];
  const sinkPort = {} as Record<Way, number>;
  let arrived: ((hit: { way: Way; first: Buffer }) => void) | undefined;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'iceslab-v2rayng-'));
    for (const way of ['direct', 'tunnel'] as const) {
      const server = createServer((s) => {
        s.on('error', () => {});
        s.once('data', (first) => {
          arrived?.({ way, first });
          s.destroy();
        });
      });
      sinkPort[way] = await listening(server);
      sinks.push(server);
    }
  });
  afterAll(async () => {
    for (const s of sinks) s.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** Where a ClientHello for `sni` comes out. */
  async function wayOf(socksPort: number, sni: string): Promise<Way> {
    const socket = await socksTo(socksPort);
    let timer: NodeJS.Timeout | undefined;
    const hit = new Promise<{ way: Way; first: Buffer }>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${sni} reached neither sink`)), 5000);
      arrived = resolve;
    });
    const tls = tlsConnect({ socket, servername: sni });
    tls.on('error', () => {});
    try {
      const { way, first } = await hit;
      // The ClientHello itself, with the name in it.
      expect(first[0]).toBe(0x16);
      expect(first.includes(sni)).toBe(true);
      return way;
    } finally {
      clearTimeout(timer);
      tls.destroy();
      socket.destroy();
    }
  }

  it.each([
    ['26.3.27', XRAY_BIN],
    ['26.12.22', XRAY_NEXT_BIN],
  ])('%s: the direct list goes direct with sniffing, into the tunnel without it', async (_core, bin) => {
    if (!bin) return;
    const children: ChildProcess[] = [];
    const start = async (name: string, config: object, port: number): Promise<void> => {
      const file = join(dir, name);
      await writeFile(file, JSON.stringify(config));
      const child = spawn(bin, ['run', '-c', file]);
      children.push(child);
      let said = '';
      child.stdout.on('data', (d) => (said += d));
      child.stderr.on('data', (d) => (said += d));
      await accepting(port, child, () => said);
    };

    try {
      const serverPort = await freePort();
      await start(
        'server.json',
        {
          log: { loglevel: 'warning' },
          inbounds: [{
            listen: '127.0.0.1', port: serverPort, protocol: 'vless',
            settings: { clients: [{ id: UUID }], decryption: 'none' },
          }],
          // 26.12.22 blocks a private target for a VLESS client unless a rule allows it.
          outbounds: [{
            protocol: 'freedom',
            settings: { redirect: `127.0.0.1:${sinkPort.tunnel}`, finalRules: [{ action: 'allow' }] },
          }],
        },
        serverPort,
      );

      const endpoint = {
        protocol: 'xray', subprotocol: 'vless', nodeId: 'n', nodeName: 'n', host: '127.0.0.1', port: serverPort,
        uri: '', uuid: UUID, flow: '', network: 'raw', securityLayer: 'none',
      } as unknown as SubscriptionEndpoint;
      const [doc] = JSON.parse(
        buildXrayJsonArray([endpoint], {
          frame: readFrame('xray-json-array', V2RAYNG_TEMPLATE_BODY),
          customDomainLists: { direct: [`domain:${DIRECT_DOMAIN}`], proxy: [], block: [] },
        }),
      ) as [Doc];

      // The test's copy: free ports, and `direct` lands on its own sink.
      const client = async (name: string, sniffing: boolean): Promise<number> => {
        const copy = structuredClone(doc);
        for (const inbound of copy.inbounds) {
          inbound.port = await freePort();
          if (!sniffing) delete inbound.sniffing;
        }
        copy.outbounds.find((o) => o.tag === 'direct')!.settings = { redirect: `127.0.0.1:${sinkPort.direct}` };
        const port = copy.inbounds.find((i) => i.protocol === 'socks')!.port;
        await start(name, copy, port);
        return port;
      };

      const sniffed = await client('client.json', true);
      expect(await wayOf(sniffed, DIRECT_DOMAIN)).toBe('direct');
      expect(await wayOf(sniffed, `online.${DIRECT_DOMAIN}`)).toBe('direct');
      expect(await wayOf(sniffed, 'other.example')).toBe('tunnel');
      const blind = await client('client-no-sniffing.json', false);
      expect(await wayOf(blind, DIRECT_DOMAIN)).toBe('tunnel');
    } finally {
      for (const child of children) child.kill('SIGKILL');
    }
  });
});
