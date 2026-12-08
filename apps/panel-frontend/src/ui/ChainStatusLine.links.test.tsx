// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import { installJsdomStubs } from '@/test/jsdomStubs';
import { renderWithProviders } from '@/test/render';
import { ChainStatusLine } from '@/ui/ChainStatusLine';

beforeAll(() => installJsdomStubs());
afterEach(cleanup);

describe('ChainStatusLine, a down link (23.4)', () => {
  it('says which link is unavailable while the process runs', () => {
    renderWithProviders(
      <ChainStatusLine facts={{ state: 'up', sentAt: '2026-12-08T10:00:00Z', version: '1.13.14', downLinks: ['out-d1-0-b1', 'out-d2'] }} />,
    );
    expect(screen.getByText(/out-d1-0-b1, out-d2/)).toBeTruthy();
    expect(screen.queryByText(/1\.13\.14/)).toBeNull();
  });
  it('without a down link it is the plain running line', () => {
    renderWithProviders(<ChainStatusLine facts={{ state: 'up', sentAt: '2026-12-08T10:00:00Z', version: '1.13.14' }} />);
    expect(screen.getByText(/1\.13\.14/)).toBeTruthy();
  });
  it('says the backup carries the traffic when the group has left the primary (23.8)', () => {
    renderWithProviders(
      <ChainStatusLine facts={{ state: 'up', sentAt: '2026-12-08T10:00:00Z', version: '1.13.14', onBackup: {} }} />,
    );
    expect(screen.getByText(/backup link/i)).toBeTruthy();
  });
  it('a down link outranks the backup line', () => {
    renderWithProviders(
      <ChainStatusLine facts={{ state: 'up', sentAt: '2026-12-08T10:00:00Z', version: '1', downLinks: ['out-d1-0'], onBackup: {} }} />,
    );
    expect(screen.getByText(/out-d1-0/)).toBeTruthy();
    expect(screen.queryByText(/backup link/i)).toBeNull();
  });
});

describe('ChainStatusLine, a rolled-back config (25.3)', () => {
  const at = new Date(Date.now() - 5 * 60_000).toISOString();
  it('says the new config did not come up and the previous one runs, with the reason', () => {
    renderWithProviders(
      <ChainStatusLine facts={{ state: 'up', sentAt: at, version: '1.13.14', rolledBack: { reason: 'bind: address already in use', at } }} />,
    );
    expect(screen.getByText(/did not come up, the previous one is running: bind: address already in use/)).toBeTruthy();
    expect(screen.queryByText(/Chain running/)).toBeNull();
  });
  it('a down link is still the louder line', () => {
    renderWithProviders(
      <ChainStatusLine facts={{ state: 'up', sentAt: at, version: '1', downLinks: ['out-d1'], rolledBack: { reason: 'x', at } }} />,
    );
    expect(screen.getByText(/out-d1/)).toBeTruthy();
    expect(screen.queryByText(/did not come up/)).toBeNull();
  });
});

