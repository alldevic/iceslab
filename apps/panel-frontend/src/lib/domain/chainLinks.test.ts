import { describe, expect, it } from 'vitest';
import type { Node } from '@/lib/domain/nodes';
import { chainFacts } from '@/lib/domain/chainStatus';
import { downLinkTags, linkRank, rankLink, stepLinks } from '@/lib/domain/chainLinks';

const SENT = '2026-12-08T10:00:00.000Z';
const node = (id: string, linkStates: unknown): Node =>
  ({ id, name: `n-${id}`, chainSentAt: SENT, chainStatus: { running: true, version: '1.13.14', linkStates } }) as unknown as Node;

const states = [
  { tag: 'out-d1-0', group: 'out-d1', state: 'up', since: SENT, selected: true, lastDelayMs: 80, failedDials2m: 2 },
  { tag: 'out-d1-0-b1', group: 'out-d1', state: 'down', since: SENT, failedDials2m: 210, consecutiveFails: 3 },
];

describe('link states on the screens (23.4)', () => {
  it('the ranks of member tags', () => {
    expect(linkRank('out-d1-0')).toBe(0);
    expect(linkRank('out-d1-0-b2')).toBe(2);
    expect(linkRank('out-d3')).toBe(0);
    expect(linkRank('out-d1-r0')).toBe(0);
    expect(linkRank('out-d1-r2')).toBe(2);
  });

  it('chainFacts names the down links and only then', () => {
    expect(chainFacts(node('a', states))).toMatchObject({ state: 'up', downLinks: ['out-d1-0-b1'] });
    expect(chainFacts(node('a', [states[0]]))).toEqual({ state: 'up', sentAt: SENT, version: '1.13.14' });
    expect(chainFacts(node('a', undefined))).toEqual({ state: 'up', sentAt: SENT, version: '1.13.14' });
    expect(downLinkTags(node('a', 'garbage'))).toEqual([]);
  });

  it('a step shows the worst link of a rank across its senders', () => {
    const links = stepLinks([node('a', states), undefined, node('b', [{ ...states[1], state: 'up' }])]);
    expect(links).toHaveLength(3);
    expect(rankLink(links, 0)).toMatchObject({ selected: true, state: 'up' });
    expect(rankLink(links, 1)).toMatchObject({ state: 'down', nodeId: 'a' });
    expect(rankLink(links, 2)).toBeUndefined();
  });

  it('a group that left its primary shows on the node line (23.8)', () => {
    const on = [
      { ...states[0], state: 'down', failover: true, switchedAt: '2026-12-08T10:05:00.000Z' },
      { ...states[1], state: 'up', selected: true, failover: true, switchedAt: '2026-12-08T10:05:00.000Z' },
    ];
    expect(chainFacts(node('a', on))).toMatchObject({ onBackup: { switchedAt: '2026-12-08T10:05:00.000Z' } });
    expect(chainFacts(node('a', states))).not.toHaveProperty('onBackup');
  });
});
