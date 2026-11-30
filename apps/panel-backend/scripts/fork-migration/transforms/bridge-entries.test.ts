import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAIN_ENTRY_PROTOCOLS } from '@iceslab/shared';
import { withClient } from '../pgutil.js';
import { newReport } from '../report.js';
import { S1, seedS1 } from '../s1-seed.js';
import { oldForkDbs, type OldForkDbs } from '../testdb.js';
import { bridgeEntriesStep, canonical, planBridgeEntries, type BridgeBinding, type BridgeCascade } from './bridge-entries.js';

const URL = process.env['DATABASE_URL']!;

const SEVEN = ['xray', 'tuic', 'hysteria', 'anytls', 'shadowtls', 'amneziawg', 'wireguard'];

const rank = (p: string): number => {
  const i = [...CHAIN_ENTRY_PROTOCOLS, 'wireguard'].indexOf(p as never);
  return i < 0 ? 99 : i;
};

describe('canonical order', () => {
  it('puts xray first and follows the shared list', () => {
    const got = canonical(['wireguard', 'tuic', 'xray', 'hysteria', 'tuic']);
    expect(got[0]).toBe('xray');
    expect(got).toEqual([...got].sort((a, b) => rank(a) - rank(b)));
    expect(new Set(got).size).toBe(4);
  });
});

function cascade(over: Partial<BridgeCascade> = {}): BridgeCascade {
  return {
    id: 'c1',
    name: 'setka-cascade',
    enabled: true,
    directions: 1,
    positionId: 'p1',
    entryProtocol: 'xray',
    entryProtocols: [],
    pool: [{ id: 'n1', name: 's1', flagged: true }],
    ...over,
  };
}
const bind = (nodeId: string, protocol: string, engine: string | null = null): BridgeBinding => ({ nodeId, protocol, engine });
const s1Bindings = (): BridgeBinding[] => [
  ...S1.map(([, protocol, engine]) => bind('n1', protocol, engine)),
  bind('n2', 'mtproto', 'mtprotoproxy'),
];

describe('the plan of the bridge flag', () => {
  it('turns the inbounds of s1 into seven entry protocols, xray the primary', () => {
    const r = planBridgeEntries([], [cascade()], s1Bindings());
    expect(r.plans).toHaveLength(1);
    expect([...r.plans[0]!.entryProtocols].sort()).toEqual([...SEVEN].sort());
    expect(r.plans[0]!.primary).toBe('xray');
    expect(r.plans[0]!.entryProtocols).toEqual(canonical(SEVEN));
    expect(r.notCarried).toEqual([]);
    expect(r.partialPools).toEqual([]);
  });

  it('leaves a cascade with two directions alone and says so', () => {
    const r = planBridgeEntries([], [cascade({ directions: 2 })], s1Bindings());
    expect(r.plans).toEqual([]);
    expect(r.notCarried).toEqual([expect.objectContaining({ node: 's1', cascade: 'setka-cascade', what: 'the whole bridge', reason: expect.stringContaining('2 directions') })]);
  });

  it('does not carry a native hysteria, xray on sing-box, mtproto, naive, mieru, a shadowsocks on xray', () => {
    const b = [bind('n1', 'tuic'), bind('n1', 'hysteria'), bind('n1', 'xray', 'singbox'), bind('n1', 'mtproto'), bind('n1', 'naive'), bind('n1', 'mieru'), bind('n1', 'shadowsocks')];
    const r = planBridgeEntries([], [cascade()], b);
    expect(r.plans[0]!.entryProtocols).toEqual(canonical(['xray', 'tuic']));
    expect(r.notCarried.map((x) => x.what).sort()).toEqual(['hysteria on its native core', 'mieru', 'mtproto', 'naive', 'shadowsocks on its native core', 'xray on sing-box'].sort());
  });

  it('takes hysteria and shadowsocks only when every binding of the pool is on sing-box', () => {
    const pool = [
      { id: 'n1', name: 's1', flagged: true },
      { id: 'n2', name: 's1b', flagged: true },
    ];
    const ok = planBridgeEntries([], [cascade({ pool })], [bind('n1', 'hysteria', 'singbox'), bind('n2', 'shadowsocks', 'singbox')]);
    expect(ok.plans[0]!.entryProtocols).toEqual(canonical(['xray', 'hysteria', 'shadowsocks']));
    const mixed = planBridgeEntries([], [cascade({ pool })], [bind('n1', 'hysteria', 'singbox'), bind('n2', 'hysteria', null)]);
    expect(mixed.plans[0]!.entryProtocols).toEqual(['xray']);
    expect(mixed.notCarried).toEqual([expect.objectContaining({ node: 's1b', what: 'hysteria on its native core' })]);
  });

  it('applies to the whole pool and warns when the flag stood on a part of it', () => {
    const pool = [
      { id: 'n1', name: 's1', flagged: true },
      { id: 'n2', name: 's1b', flagged: false },
    ];
    const r = planBridgeEntries([], [cascade({ pool })], [bind('n1', 'tuic'), bind('n2', 'anytls')]);
    expect(r.plans[0]!.entryProtocols).toEqual(canonical(['xray', 'tuic'])); // only what the flagged node binds
    expect(r.partialPools).toEqual([{ cascade: 'setka-cascade', flagged: ['s1'], notFlagged: ['s1b'] }]);
  });

  it('keeps the protocol the position already had, a disabled cascade, and a flagged node outside position 0', () => {
    const had = planBridgeEntries([], [cascade({ entryProtocol: 'hysteria' })], [bind('n1', 'tuic')]);
    expect(had.plans[0]!.entryProtocols).toEqual(canonical(['hysteria', 'tuic']));
    expect(had.plans[0]!.primary).toBe('hysteria');
    const off = planBridgeEntries([{ id: 'n9', name: 'lone', flagged: true }], [cascade({ enabled: false })], [bind('n1', 'tuic')]);
    expect(off.plans).toEqual([]);
    expect(off.notCarried.map((x) => x.node).sort()).toEqual(['lone', 's1']);
  });
});

describe('the step on the database', () => {
  let dbs: OldForkDbs;
  beforeAll(async () => {
    dbs = await oldForkDbs(URL);
  }, 120_000);
  afterAll(async () => {
    await dbs?.cleanup();
  }, 60_000);

  /** The migration of milestone 21.1 adds this column; an old-fork database does not have it, so the test adds it the way that migration does. */
  const addColumn = (url: string): Promise<unknown> =>
    withClient(url, (c) => c.query(`ALTER TABLE cascade_positions ADD COLUMN entry_protocols varchar(32)[] NOT NULL DEFAULT '{}'`));
  const position = (url: string): Promise<{ entry_protocol: string | null; entry_protocols: string[] }> =>
    withClient(url, async (c) => (await c.query(`SELECT entry_protocol, entry_protocols FROM cascade_positions`)).rows[0]);

  it('fails with a clear message when the column of 21.1 is missing and a node has the flag', async () => {
    const db = await dbs.copy('empty');
    await seedS1(db.url, 1);
    await expect(withClient(db.url, (c) => bridgeEntriesStep(c, newReport('t')))).rejects.toThrow(/cascade_positions\.entry_protocols does not exist/);
  }, 60_000);

  it('does nothing, and needs no column, when no node has the flag', async () => {
    const db = await dbs.copy('empty');
    const r = newReport('t');
    await withClient(db.url, (c) => bridgeEntriesStep(c, r));
    expect(r.steps[0]).toMatchObject({ step: 'bridge-entries', status: 'skipped' });
  }, 60_000);

  it('gives the s1 cascade its seven protocols and the primary in entry_protocol', async () => {
    const db = await dbs.copy('empty');
    await seedS1(db.url, 1);
    await addColumn(db.url);
    const r = newReport('t');
    await withClient(db.url, (c) => bridgeEntriesStep(c, r));
    const p = await position(db.url);
    expect([...p.entry_protocols].sort()).toEqual([...SEVEN].sort());
    expect(p.entry_protocols).toEqual(canonical(SEVEN));
    expect(p.entry_protocol).toBe('xray');
    expect(r.steps[0]).toMatchObject({ step: 'bridge-entries', status: 'done' });
    expect(r.warnings.map((w) => w.code)).toEqual([]); // nothing of s1 is left out
  }, 60_000);

  it('does not touch a cascade with two directions and writes it to the report', async () => {
    const db = await dbs.copy('empty');
    await seedS1(db.url, 2);
    await addColumn(db.url);
    const r = newReport('t');
    await withClient(db.url, (c) => bridgeEntriesStep(c, r));
    expect(await position(db.url)).toEqual({ entry_protocol: 'xray', entry_protocols: [] });
    expect(r.warnings.map((w) => w.code)).toEqual(['bridge-entries-not-carried']);
    expect(JSON.stringify(r.warnings[0]!.details)).toContain('2 directions');
  }, 60_000);

  it('is the same on a second run', async () => {
    const db = await dbs.copy('empty');
    await seedS1(db.url, 1);
    await addColumn(db.url);
    await withClient(db.url, (c) => bridgeEntriesStep(c, newReport('t')));
    const once = await position(db.url);
    await withClient(db.url, (c) => bridgeEntriesStep(c, newReport('t')));
    expect(await position(db.url)).toEqual(once);
  }, 60_000);
});
