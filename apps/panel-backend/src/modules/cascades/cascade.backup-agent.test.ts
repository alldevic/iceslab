import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { backupLinkPort } from '@iceslab/shared';
import { buildApp } from '../../app.js';
import { prisma } from '../../prisma.js';
import { closeRedis } from '../../lib/infra/redis.js';
import { cleanDatabase } from '../../../tests/helpers/db.js';
import { registerAndLogin } from '../../../tests/helpers/auth.js';

/**
 * 24.4: a save that adds or changes a backup link needs `chain-failover-2` on
 * both ends of the step (refusal, no data yet = refusal, before the 23.5
 * question), and the backup's ports are asked of what the agents report.
 * A save that leaves the backups as they were, or removes them, is not asked.
 */
let app: FastifyInstance;
let token: string;
let seq = 0;
const auth = () => ({ authorization: `Bearer ${token}` });

beforeEach(async () => {
  app = await buildApp();
  await cleanDatabase();
  token = await registerAndLogin(app);
  seq = 0;
});
afterEach(async () => {
  await app.close();
});
afterAll(async () => {
  await prisma.$disconnect();
  await closeRedis();
});

async function makeNode(name: string, features: string[] = []): Promise<string> {
  seq += 1;
  const res = await app.inject({ method: 'POST', url: '/api/nodes', headers: auth(), payload: { name, address: `ba-${seq}.test`, protocol: 'xray' } });
  expect(res.statusCode, res.body).toBe(201);
  const id = JSON.parse(res.body).id as string;
  await prisma.node.update({ where: { id }, data: { agentFeatures: features } });
  return id;
}
const NEW = ['chain-rollback', 'chain-failover-2'];
const body = (a: string, z: string, backups?: { linkProtocol: string }[], extra: Record<string, unknown> = {}) => ({
  positions: [{ position: 0, nodeIds: [a], entryProtocol: 'xray', linkProtocol: 'vless', ...(backups ? { backupLinks: backups } : {}) }],
  directions: [{ countryCode: 'NL', nodeIds: [z] }],
  ...extra,
});
const create = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/cascades', headers: auth(), payload: { name: 'ru-nl', enabled: true, ...payload } as never });
const put = (id: string, payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: `/api/cascades/${id}`, headers: auth(), payload: payload as never });
const err = (r: { body: string }) => JSON.parse(r.body) as { error: string; nodes?: { nodeName: string; features: string[]; noData: boolean }[]; conflicts?: { nodeName: string; port: number; transport: string; profileName: string; holder: string }[] };

describe('backup link needs chain-failover-2 on both ends (24.4)', () => {
  it('create: both ends without data are refused and named; nothing is written', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    const res = await create(body(a, z, [{ linkProtocol: 'hy2' }]));
    expect(res.statusCode, res.body).toBe(409);
    const r = err(res);
    expect(r.error).toBe('CHAIN_AGENT_TOO_OLD');
    expect(r.nodes).toEqual([
      { nodeName: 'nl-01', features: [], noData: true },
      { nodeName: 'ru-01', features: [], noData: true },
    ]);
    expect(await prisma.cascade.count()).toBe(0);
  });

  it('only the end that lacks the feature is named, with what it reports; an agent with it on both ends saves', async () => {
    const [a, z] = [await makeNode('ru-01', NEW), await makeNode('nl-01', ['chain-rollback'])];
    const res = await create(body(a, z, [{ linkProtocol: 'hy2' }]));
    expect(res.statusCode, res.body).toBe(409);
    expect(err(res).nodes).toEqual([{ nodeName: 'nl-01', features: ['chain-rollback'], noData: false }]);
    await prisma.node.update({ where: { id: z }, data: { agentFeatures: NEW } });
    expect((await create(body(a, z, [{ linkProtocol: 'hy2' }]))).statusCode).toBe(201);
    expect(await prisma.cascadeBackupLink.count()).toBe(1);
  });

  it('no backup: nodes without the feature save as before', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    const res = await create(body(a, z));
    expect(res.statusCode, res.body).toBe(201);
    const id = JSON.parse(res.body).id as string;
    expect((await put(id, { name: 'renamed' })).statusCode).toBe(200);
  });

  it('edit: an unchanged or removed backup is not asked; an added or changed one is, before the restart question', async () => {
    const [a, z] = [await makeNode('ru-01', NEW), await makeNode('nl-01', NEW)];
    const res = await create(body(a, z, [{ linkProtocol: 'hy2' }]));
    expect(res.statusCode, res.body).toBe(201);
    const c = JSON.parse(res.body) as { id: string; directions: { id: string }[] };
    // The agents are older now (a downgrade, or a wiped column): the stored config stays savable.
    await prisma.node.updateMany({ where: { id: { in: [a, z] } }, data: { agentFeatures: [] } });
    const same = body(a, z, [{ linkProtocol: 'hy2' }]);
    expect((await put(c.id, { ...same, confirmChainRestart: false })).statusCode).toBe(200);
    expect((await put(c.id, { name: 'ru-nl-2' })).statusCode).toBe(200);
    // A second backup at rank 2 adds a leg: refused, and the answer is the agent's, not the 23.5 question.
    let r = await put(c.id, { ...body(a, z, [{ linkProtocol: 'hy2' }, { linkProtocol: 'tuic' }]), confirmChainRestart: false });
    expect(r.statusCode, r.body).toBe(409);
    expect(err(r).error).toBe('CHAIN_AGENT_TOO_OLD');
    // The cell of the stored backup changed: also a change.
    r = await put(c.id, { ...body(a, z, [{ linkProtocol: 'tuic' }]), confirmChainRestart: true });
    expect(err(r).error).toBe('CHAIN_AGENT_TOO_OLD');
    expect(await prisma.cascadeBackupLink.count()).toBe(1);
    // Removing the backups is not asked.
    r = await put(c.id, { ...body(a, z, []), confirmChainRestart: true });
    expect(r.statusCode, r.body).toBe(200);
    expect(await prisma.cascadeBackupLink.count()).toBe(0);
    // And adding one back is.
    r = await put(c.id, { ...body(a, z, [{ linkProtocol: 'hy2' }]), confirmChainRestart: true });
    expect(err(r).error).toBe('CHAIN_AGENT_TOO_OLD');
  });
});

describe('the ports of a backup link against what the agents report (24.4)', () => {
  const chainWith = (reserved: { owner: string; port: number; transport: string }[]) => ({ running: true, reservedPorts: reserved });

  it('a core service on the receiving node holding the backup port refuses; the same port on the other transport does not', async () => {
    const [a, z] = [await makeNode('ru-01', NEW), await makeNode('nl-01', NEW)];
    const port = backupLinkPort(1, 0);
    // hy2 is UDP: a TCP holder of the number is another socket.
    await prisma.node.update({ where: { id: z }, data: { chainStatus: chainWith([{ owner: 'hysteria-auth', port, transport: 'tcp' }]) } });
    expect((await create(body(a, z, [{ linkProtocol: 'hy2' }]))).statusCode).toBe(201);
    await cleanDatabase();
    token = await registerAndLogin(app);
    const [a2, z2] = [await makeNode('ru-02', NEW), await makeNode('nl-02', NEW)];
    await prisma.node.update({ where: { id: z2 }, data: { chainStatus: chainWith([{ owner: 'hysteria-auth', port, transport: 'udp' }]) } });
    const res = await create(body(a2, z2, [{ linkProtocol: 'hy2' }], { name: 'x' }));
    expect(res.statusCode, res.body).toBe(409);
    expect(err(res).error).toBe('LINK_PORT_IN_USE');
    expect(err(res).conflicts).toEqual([{ nodeName: 'nl-02', port, transport: 'udp', profileName: 'hysteria-auth', holder: 'core-service' }]);
    expect(await prisma.cascade.count()).toBe(0);
  });

  it('the sender\'s clash_api port held by another service refuses; the chain\'s own reservation does not', async () => {
    const [a, z] = [await makeNode('ru-01', NEW), await makeNode('nl-01', NEW)];
    await prisma.node.update({ where: { id: a }, data: { chainStatus: chainWith([{ owner: 'chain-clash-api', port: 25001, transport: 'tcp' }]) } });
    const ok = await create(body(a, z, [{ linkProtocol: 'hy2' }]));
    expect(ok.statusCode, ok.body).toBe(201);
    const id = JSON.parse(ok.body).id as string;
    // A second backup on the same step while the chain already holds its clash_api: still fine.
    expect((await put(id, body(a, z, [{ linkProtocol: 'hy2' }, { linkProtocol: 'tuic' }]))).statusCode).toBe(200);
    await prisma.node.update({ where: { id: a }, data: { chainStatus: chainWith([{ owner: 'singbox-api', port: 25001, transport: 'tcp' }]) } });
    const res = await put(id, body(a, z, [{ linkProtocol: 'hy2' }, { linkProtocol: 'tuic' }, { linkProtocol: 'vless' }]));
    expect(res.statusCode, res.body).toBe(409);
    expect(err(res).conflicts).toEqual([{ nodeName: 'ru-01', port: 25001, transport: 'tcp', profileName: 'singbox-api', holder: 'core-service' }]);
    // The legs the save leaves as they are are not asked: the stored two stay savable.
    expect((await put(id, body(a, z, [{ linkProtocol: 'hy2' }, { linkProtocol: 'tuic' }]))).statusCode).toBe(200);
  });
});

describe('switching a stored cascade on asks the backup gates again (25.4)', () => {
  const chainWith = (reserved: { owner: string; port: number; transport: string }[]) => ({ running: true, reservedPorts: reserved });

  /** A cascade with one backup link, saved while the agents were new and switched off, then the agents are old. */
  async function offWithBackup(): Promise<{ id: string; a: string; z: string }> {
    const [a, z] = [await makeNode('ru-01', NEW), await makeNode('nl-01', NEW)];
    const res = await create(body(a, z, [{ linkProtocol: 'hy2' }], { enabled: false }));
    expect(res.statusCode, res.body).toBe(201);
    return { id: JSON.parse(res.body).id as string, a, z };
  }

  it('the toggle alone is refused on an agent without chain-failover-2, and nothing is switched on', async () => {
    const { id, a } = await offWithBackup();
    await prisma.node.update({ where: { id: a }, data: { agentFeatures: ['chain-rollback'] } });
    const r = await put(id, { enabled: true });
    expect(r.statusCode, r.body).toBe(409);
    expect(err(r).error).toBe('CHAIN_AGENT_TOO_OLD');
    expect(err(r).nodes).toEqual([{ nodeName: 'ru-01', features: ['chain-rollback'], noData: false }]);
    expect((await prisma.cascade.findUniqueOrThrow({ where: { id } })).enabled).toBe(false);
    // Rename without the toggle is still not asked: the stored legs are not added.
    expect((await put(id, { name: 'renamed' })).statusCode).toBe(200);
  });

  it('the toggle alone is refused over a port a core service of the node holds', async () => {
    const { id, z } = await offWithBackup();
    const port = backupLinkPort(1, 0);
    await prisma.node.update({ where: { id: z }, data: { chainStatus: chainWith([{ owner: 'hysteria-auth', port, transport: 'udp' }]) } });
    const r = await put(id, { enabled: true });
    expect(r.statusCode, r.body).toBe(409);
    expect(err(r).error).toBe('LINK_PORT_IN_USE');
    expect(err(r).conflicts).toEqual([{ nodeName: 'nl-01', port, transport: 'udp', profileName: 'hysteria-auth', holder: 'core-service' }]);
    expect((await prisma.cascade.findUniqueOrThrow({ where: { id } })).enabled).toBe(false);
    await prisma.node.update({ where: { id: z }, data: { chainStatus: chainWith([]) } });
    expect((await put(id, { enabled: true })).statusCode).toBe(200);
  });

  it('a cascade without a backup is switched on on an old agent as before', async () => {
    const [a, z] = [await makeNode('ru-01'), await makeNode('nl-01')];
    const res = await create(body(a, z, undefined, { enabled: false }));
    const id = JSON.parse(res.body).id as string;
    expect((await put(id, { enabled: true })).statusCode).toBe(200);
  });
});
