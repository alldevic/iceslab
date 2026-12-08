// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import { installJsdomStubs } from '@/test/jsdomStubs';
import { renderWithProviders } from '@/test/render';
import { StepLinks } from '@/contours/cascades/components/StepLinks';

beforeAll(() => installJsdomStubs());
afterEach(cleanup);

describe('StepLinks', () => {
  it('draws each link with its state, selection, probe and failed dials', () => {
    renderWithProviders(
      <StepLinks
        links={[
          { nodeId: 'a', nodeName: 'entry', tag: 'out-d1-0', group: 'out-d1', state: 'up', since: '2026-12-08T10:00:00Z', selected: true, lastDelayMs: 80, failedDials2m: 2 },
          { nodeId: 'a', nodeName: 'entry', tag: 'out-d1-0-b1', group: 'out-d1', state: 'down', since: '2026-12-08T10:00:00Z', failedDials2m: 210, consecutiveFails: 3 },
        ]}
      />,
    );
    const primary = screen.getByTestId('step-link-out-d1-0');
    expect(primary.textContent).toMatch(/80/);
    expect(primary.querySelector('[data-state="up"]')).not.toBeNull();
    const backup = screen.getByTestId('step-link-out-d1-0-b1');
    expect(backup.querySelector('[data-state="down"]')).not.toBeNull();
    expect(backup.textContent).toMatch(/210/);
  });
  it('says the backup works when a member row carries failover (23.8)', () => {
    renderWithProviders(
      <StepLinks
        links={[
          { nodeId: 'a', nodeName: 'entry', tag: 'out-d1-0', group: 'out-d1', state: 'down', since: '2026-12-08T10:00:00Z', failover: true, switchedAt: '2026-12-08T10:00:20Z' },
          { nodeId: 'a', nodeName: 'entry', tag: 'out-d1-0-b1', group: 'out-d1', state: 'up', since: '2026-12-08T10:00:00Z', selected: true, failover: true },
        ]}
      />,
    );
    expect(screen.getByTestId('step-on-backup')).toBeTruthy();
  });
  it('no backup line while every group is on its primary', () => {
    renderWithProviders(
      <StepLinks links={[{ nodeId: 'a', nodeName: 'entry', tag: 'out-d1-0', group: 'out-d1', state: 'up', since: '2026-12-08T10:00:00Z', selected: true }]} />,
    );
    expect(screen.queryByTestId('step-on-backup')).toBeNull();
  });
  it('is silent without links', () => {
    renderWithProviders(<StepLinks links={[]} />);
    expect(screen.queryByTestId('step-links')).toBeNull();
  });
});
