import { UpdateSettingsSchema } from '../settings/settings.schemas.js';
import { describe, expect, it } from 'vitest';
import type { ChainLinkStat, ChainLinkState, StoredChainStatus } from '@iceslab/shared';
import {
  DEFAULT_LINK_THRESHOLDS,
  chainWorthWriting,
  deriveLinkStates,
  linkSettingsOf,
  storedChainOf,
} from './chain-links.js';

const T0 = '2026-12-08T10:00:00.000Z';
const T1 = '2026-12-08T10:00:30.000Z';
const T2 = '2026-12-08T10:01:00.000Z';

const member = (tag: string, extra: Partial<ChainLinkStat> = {}): ChainLinkStat => ({
  tag,
  group: 'out-d1',
  selected: false,
  failedDials2m: 0,
  ...extra,
});
const run = (links: ChainLinkStat[] | undefined, running = true) => ({ running, links });

describe('deriveLinkStates: thresholds', () => {
  it('a member under both thresholds is up and no change', () => {
    const d = deriveLinkStates(null, run([member('m1', { failedDials2m: 99, consecutiveFails: 2 })]), DEFAULT_LINK_THRESHOLDS, T0);
    expect(d.states).toHaveLength(1);
    expect(d.states[0]).toMatchObject({ tag: 'm1', group: 'out-d1', state: 'up', since: T0 });
    expect(d.changes).toEqual([]);
  });

  it('down at 100 failed dials, not at 99', () => {
    expect(deriveLinkStates(null, run([member('m1', { failedDials2m: 100 })]), DEFAULT_LINK_THRESHOLDS, T0).changes).toEqual([
      { tag: 'm1', group: 'out-d1', to: 'down', failedDials2m: 100 },
    ]);
    expect(deriveLinkStates(null, run([member('m1', { failedDials2m: 99 })]), DEFAULT_LINK_THRESHOLDS, T0).changes).toEqual([]);
  });

  it('down at 3 failed probes in a row, with few dials', () => {
    const d = deriveLinkStates(null, run([member('m1', { failedDials2m: 1, consecutiveFails: 3 })]), DEFAULT_LINK_THRESHOLDS, T0);
    expect(d.states[0]!.state).toBe('down');
    expect(d.changes[0]).toMatchObject({ to: 'down', consecutiveFails: 3 });
  });

  it('a missing consecutiveFails is unknown: only the dials decide', () => {
    const d = deriveLinkStates(null, run([member('m1', { failedDials2m: 5 })]), DEFAULT_LINK_THRESHOLDS, T0);
    expect(d.states[0]!.state).toBe('up');
    expect(d.states[0]).not.toHaveProperty('consecutiveFails');
  });

  it('the operator thresholds are used', () => {
    const d = deriveLinkStates(null, run([member('m1', { failedDials2m: 10, consecutiveFails: 1 })]), { dials: 10, probes: 5 }, T0);
    expect(d.states[0]!.state).toBe('down');
    const e = deriveLinkStates(null, run([member('m1', { failedDials2m: 1, consecutiveFails: 5 })]), { dials: 500, probes: 5 }, T0);
    expect(e.states[0]!.state).toBe('down');
  });

  it('a single leg out-dN is a link only while it fails; group rows and other tags are not links', () => {
    const rows: ChainLinkStat[] = [
      { tag: 'out-d1', now: 'm1', failedDials2m: 500 }, // a group's own row
      { tag: 'direct', failedDials2m: 900 },
      { tag: 'out-d2', failedDials2m: 120 },
      { tag: 'out-d3', failedDials2m: 4 },
    ];
    const d = deriveLinkStates(null, run(rows), DEFAULT_LINK_THRESHOLDS, T0);
    expect(d.states.map((s) => s.tag)).toEqual(['out-d2']);
    expect(d.states[0]!.group).toBeUndefined();
    expect(d.changes.map((c) => c.tag)).toEqual(['out-d2']);
  });
});

describe('deriveLinkStates: hysteresis', () => {
  const down = (): ChainLinkState[] =>
    deriveLinkStates(null, run([member('m1', { failedDials2m: 200 })]), DEFAULT_LINK_THRESHOLDS, T0).states;

  it('a down link stays down while it is over, and keeps its since', () => {
    const d = deriveLinkStates(down(), run([member('m1', { failedDials2m: 300 })]), DEFAULT_LINK_THRESHOLDS, T1);
    expect(d.states[0]).toMatchObject({ state: 'down', since: T0, failedDials2m: 300 });
    expect(d.changes).toEqual([]);
  });

  it('one quiet poll is not recovery, the second is', () => {
    const first = deriveLinkStates(down(), run([member('m1', { failedDials2m: 0 })]), DEFAULT_LINK_THRESHOLDS, T1);
    expect(first.states[0]).toMatchObject({ state: 'down', recovering: 1, since: T0 });
    expect(first.changes).toEqual([]);
    const second = deriveLinkStates(first.states, run([member('m1', { failedDials2m: 0 })]), DEFAULT_LINK_THRESHOLDS, T2);
    expect(second.states[0]).toMatchObject({ state: 'up', since: T2 });
    expect(second.states[0]).not.toHaveProperty('recovering');
    expect(second.changes).toEqual([{ tag: 'm1', group: 'out-d1', to: 'up', failedDials2m: 0 }]);
  });

  it('a relapse between the two quiet polls resets the count', () => {
    const first = deriveLinkStates(down(), run([member('m1')]), DEFAULT_LINK_THRESHOLDS, T1);
    const relapse = deriveLinkStates(first.states, run([member('m1', { failedDials2m: 150 })]), DEFAULT_LINK_THRESHOLDS, T2);
    expect(relapse.states[0]).toMatchObject({ state: 'down', since: T0 });
    expect(relapse.states[0]).not.toHaveProperty('recovering');
    expect(relapse.changes).toEqual([]);
    const again = deriveLinkStates(relapse.states, run([member('m1')]), DEFAULT_LINK_THRESHOLDS, T2);
    expect(again.states[0]).toMatchObject({ state: 'down', recovering: 1 });
  });

  it('a single leg that stops being listed recovers after two polls and is then dropped', () => {
    const start = deriveLinkStates(null, run([{ tag: 'out-d1', failedDials2m: 400 }]), DEFAULT_LINK_THRESHOLDS, T0).states;
    const a = deriveLinkStates(start, run(undefined), DEFAULT_LINK_THRESHOLDS, T1);
    expect(a.states).toMatchObject([{ tag: 'out-d1', state: 'down', recovering: 1 }]);
    const b = deriveLinkStates(a.states, run(undefined), DEFAULT_LINK_THRESHOLDS, T2);
    expect(b.states).toEqual([]);
    expect(b.changes).toEqual([{ tag: 'out-d1', to: 'up', failedDials2m: 0 }]);
  });

  it('a chain that is not running says nothing: states are kept, no change', () => {
    const d = deriveLinkStates(down(), run(undefined, false), DEFAULT_LINK_THRESHOLDS, T1);
    expect(d.states).toEqual(down());
    expect(d.changes).toEqual([]);
  });

  it('records the selected mark and the last delay of a member', () => {
    const d = deriveLinkStates(null, run([member('m1', { selected: true, lastDelayMs: 87 })]), DEFAULT_LINK_THRESHOLDS, T0);
    expect(d.states[0]).toMatchObject({ selected: true, lastDelayMs: 87, failedDials2m: 0 });
  });
});

describe('write only on change', () => {
  const chain = (links: ChainLinkStat[]) => ({ running: true, reservedPorts: [], links });
  const store = (links: ChainLinkStat[], prior: StoredChainStatus | null, at: string) => {
    const c = chain(links);
    const d = deriveLinkStates(prior?.linkStates, c, DEFAULT_LINK_THRESHOLDS, at);
    return storedChainOf(c, d.states, prior, at);
  };

  it('storedChainOf drops the raw rows', () => {
    const s = store([member('m1')], null, T0);
    expect(s).not.toHaveProperty('links');
    expect(s.linkStates).toHaveLength(1);
    expect(s.linksObservedAt).toBe(T0);
  });

  it('moving counters are not a write; a state change, a selection change and the heartbeat are', () => {
    const base = store([member('m1', { selected: true, lastDelayMs: 80, failedDials2m: 1 })], null, T0);
    const t = (s: string) => Date.parse(s);
    const same = store([member('m1', { selected: true, lastDelayMs: 95, failedDials2m: 7, consecutiveFails: 1 })], base, T1);
    expect(same.linksObservedAt).toBe(T0);
    expect(chainWorthWriting(base, same, t(T1))).toBe(false);
    const selection = store([member('m1', { selected: false })], base, T1);
    expect(chainWorthWriting(base, selection, t(T1))).toBe(true);
    const wentDown = store([member('m1', { selected: true, failedDials2m: 100 })], base, T1);
    expect(chainWorthWriting(base, wentDown, t(T1))).toBe(true);
    expect(chainWorthWriting(base, same, t(T0) + 10 * 60 * 1000)).toBe(true);
  });

  it('a block without links is compared as before (version, running, ports)', () => {
    const a: StoredChainStatus = { running: true, version: '1.13.14', reservedPorts: [] };
    expect(chainWorthWriting(a, { ...a }, Date.now())).toBe(false);
    expect(chainWorthWriting(a, { ...a, running: false }, Date.now())).toBe(true);
    expect(chainWorthWriting(null, null, Date.now())).toBe(false);
    expect(chainWorthWriting(null, a, Date.now())).toBe(true);
    expect(chainWorthWriting(a, null, Date.now())).toBe(true);
  });

  it('raw rows left in a block stored by 23.4 part A are replaced once', () => {
    const old = { running: true, reservedPorts: [], links: [member('m1')] } as unknown as StoredChainStatus;
    const fresh = store([], null, T0);
    expect(chainWorthWriting(old, fresh, Date.parse(T0))).toBe(true);
  });
});

describe('linkSettingsOf', () => {
  it('defaults: alerts on, 100 dials, 3 probes', () => {
    expect(linkSettingsOf([])).toEqual({ alerts: true, thresholds: { dials: 100, probes: 3 } });
  });
  it('reads the operator values and ignores unreadable ones', () => {
    expect(
      linkSettingsOf([
        { key: 'linkAlerts', value: false },
        { key: 'linkDownDials', value: 40 },
        { key: 'linkDownProbes', value: 0 },
      ]),
    ).toEqual({ alerts: false, thresholds: { dials: 40, probes: 3 } });
    expect(linkSettingsOf([{ key: 'linkDownDials', value: 'x' }]).thresholds.dials).toBe(100);
  });
});

describe('the link settings in the settings schema', () => {
  it('takes the three keys, null clears one', () => {
    expect(UpdateSettingsSchema.parse({ linkAlerts: false, linkDownDials: 50, linkDownProbes: null })).toMatchObject({
      linkAlerts: false,
      linkDownDials: 50,
      linkDownProbes: null,
    });
  });
  it('refuses a threshold the poller would not read', () => {
    for (const bad of [
      { linkDownDials: 0 },
      { linkDownDials: 100001 },
      { linkDownDials: 1.5 },
      { linkDownProbes: 0 },
      { linkDownProbes: 101 },
      { linkAlerts: 'yes' },
    ]) {
      expect(UpdateSettingsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('deriveLinkStates: failover groups (23.8)', () => {
  const group = (extra: Partial<ChainLinkStat> = {}): ChainLinkStat => ({ tag: 'out-d1', now: 'out-d1-0-b1', failedDials2m: 0, ...extra });

  it('a member with health down is down at once, below every threshold', () => {
    const d = deriveLinkStates(null, run([member('out-d1-0', { health: 'down', failedDials2m: 0, consecutiveFails: 1 })]), DEFAULT_LINK_THRESHOLDS, T0);
    expect(d.states[0]).toMatchObject({ tag: 'out-d1-0', state: 'down', since: T0 });
    expect(d.changes).toEqual([{ tag: 'out-d1-0', group: 'out-d1', to: 'down', failedDials2m: 0, consecutiveFails: 1 }]);
  });

  it('health is the only reading where it is present; thresholds stay where it is absent', () => {
    const up = deriveLinkStates(null, run([member('m1', { health: 'up', failedDials2m: 500, consecutiveFails: 9 })]), DEFAULT_LINK_THRESHOLDS, T0);
    expect(up.states[0]!.state).toBe('up');
    const none = deriveLinkStates(null, run([member('m1', { failedDials2m: 100 })]), DEFAULT_LINK_THRESHOLDS, T0);
    expect(none.states[0]!.state).toBe('down');
  });

  it('health unknown (24.2) is no data: the thresholds decide, and it is not a verdict of recovery', () => {
    const quiet = deriveLinkStates(null, run([member('m1', { health: 'unknown', consecutiveFails: 1 })]), DEFAULT_LINK_THRESHOLDS, T0);
    expect(quiet.states[0]!.state).toBe('up');
    expect(quiet.changes).toEqual([]);
    const loud = deriveLinkStates(null, run([member('m1', { health: 'unknown', failedDials2m: 100 })]), DEFAULT_LINK_THRESHOLDS, T0);
    expect(loud.states[0]!.state).toBe('down');
    const d2 = deriveLinkStates(loud.states, run([member('m1', { health: 'unknown' })]), DEFAULT_LINK_THRESHOLDS, T1);
    expect(d2.states[0]).toMatchObject({ state: 'down', recovering: 1 });
  });

  it('a down member comes back up at once on health up, no second poll', () => {
    const d1 = deriveLinkStates(null, run([member('m1', { health: 'down' })]), DEFAULT_LINK_THRESHOLDS, T0);
    const d2 = deriveLinkStates(d1.states, run([member('m1', { health: 'up' })]), DEFAULT_LINK_THRESHOLDS, T1);
    expect(d2.states[0]).toMatchObject({ state: 'up', since: T1 });
    expect(d2.states[0]!.recovering).toBeUndefined();
    expect(d2.changes).toMatchObject([{ tag: 'm1', to: 'up' }]);
  });

  it('without health the two-poll recovery stays', () => {
    const d1 = deriveLinkStates(null, run([member('m1', { consecutiveFails: 99 })]), DEFAULT_LINK_THRESHOLDS, T0);
    const d2 = deriveLinkStates(d1.states, run([member('m1', { failedDials2m: 0 })]), DEFAULT_LINK_THRESHOLDS, T1);
    expect(d2.states[0]).toMatchObject({ state: 'down', recovering: 1 });
  });

  it('a group with failover puts failover and switchedAt on its members; a group at home does not', () => {
    const rows = [
      group({ failover: true, switchedAt: T1 }),
      member('out-d1-0', { health: 'down' }),
      member('out-d1-0-b1', { health: 'up', selected: true }),
    ];
    const d = deriveLinkStates(null, run(rows), DEFAULT_LINK_THRESHOLDS, T2);
    expect(d.states.map((s) => [s.tag, s.failover, s.switchedAt])).toEqual([
      ['out-d1-0', true, T1],
      ['out-d1-0-b1', true, T1],
    ]);
    const home = deriveLinkStates(null, run([group({ failover: false, now: 'out-d1-0' }), member('out-d1-0', { health: 'up' })]), DEFAULT_LINK_THRESHOLDS, T2);
    expect(home.states[0]).not.toHaveProperty('failover');
  });

  it('the urltest of a pool\'s rank under the selector is a link of its own; its members too', () => {
    const rows = [
      group({ failover: true, now: 'out-d1-0-b1', switchedAt: T1 }),
      { tag: 'out-d1-r0', group: 'out-d1', now: 'out-d1-0', health: 'down' as const, failedDials2m: 0 },
      member('out-d1-0', { group: 'out-d1-r0' }),
    ];
    const d = deriveLinkStates(null, run(rows), DEFAULT_LINK_THRESHOLDS, T2);
    expect(d.states.map((s) => [s.tag, s.state, s.failover])).toEqual([
      ['out-d1-r0', 'down', true],
      ['out-d1-0', 'up', undefined],
    ]);
  });

  it('a failover change is a stored change: it rewrites the row', () => {
    const rows = [member('out-d1-0', { health: 'up' })];
    const at = deriveLinkStates(null, run(rows), DEFAULT_LINK_THRESHOLDS, T0);
    const sw = deriveLinkStates(at.states, run([group({ failover: true, switchedAt: T1 }), ...rows]), DEFAULT_LINK_THRESHOLDS, T1);
    const a = storedChainOf({ running: true, reservedPorts: [] }, at.states, null, T0);
    const b = storedChainOf({ running: true, reservedPorts: [] }, sw.states, a, T1);
    expect(chainWorthWriting(a, b, Date.parse(T1))).toBe(true);
  });
});
