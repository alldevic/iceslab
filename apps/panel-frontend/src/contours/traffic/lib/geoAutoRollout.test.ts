import { describe, expect, it } from 'vitest';
import { windowDraft } from '@/contours/traffic/lib/geoAutoRollout';

describe('the automatic rollout window field', () => {
  it('empty is any time, a window is kept as typed', () => {
    expect(windowDraft('  ')).toEqual({ ok: true, value: null });
    expect(windowDraft('03:00-05:00')).toEqual({ ok: true, value: '03:00-05:00' });
    expect(windowDraft(' 22:00-06:00 ')).toEqual({ ok: true, value: '22:00-06:00' });
  });

  it('refuses a malformed window and one with equal ends', () => {
    for (const w of ['3:00-5:00', '24:00-05:00', '03:00', '03:00-03:00', '03:60-04:00']) {
      expect(windowDraft(w), w).toEqual({ ok: false });
    }
  });
});
