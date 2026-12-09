// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { installJsdomStubs } from '@/test/jsdomStubs';
import { renderWithProviders } from '@/test/render';
import { chainRefusalView } from '@/lib/domain/chainRetry';
import { ChainRefusedHint } from '@/contours/nodes/components/NodeEdit/ChainRefusedHint';
import { ChainRestartQuestion } from '@/ui/ChainRestartQuestion';
import { api } from '@/lib/net/client';

beforeAll(() => installJsdomStubs());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const refused = [{ key: 'k1', at: '2026-12-09T10:00:00Z', reason: 'bind: address already in use' }];
const withRetry = { id: 'n1', agentFeatures: ['chain-retry'], chainStatus: { running: true, refused } };

describe('chainRefusalView (26.3)', () => {
  it('lists the refusals; the button needs the chain-retry feature', () => {
    expect(chainRefusalView(withRetry)).toEqual({ rows: refused, canRetry: true });
    expect(chainRefusalView({ chainStatus: { running: true, refused }, agentFeatures: ['chain-rollback-2'] })).toEqual({ rows: refused, canRetry: false });
  });
  it('an agent without chain-retry that rolled back: the manual hint, no button', () => {
    const v = chainRefusalView({ agentFeatures: ['chain-rollback-2'], chainStatus: { running: true, rolledBack: { reason: 'x', at: '2026-12-09T10:00:00Z' } } });
    expect(v?.canRetry).toBe(false);
    expect(v?.rows[0]?.reason).toBe('x');
  });
  it('27.2: an agent from before chain-rollback-2 (24.1) gets no manual hint: it has no chain.refused', () => {
    const rolledBack = { reason: 'x', at: '2026-12-09T10:00:00Z' };
    expect(chainRefusalView({ agentFeatures: ['chain-rollback'], chainStatus: { running: true, rolledBack } })).toBeNull();
    expect(chainRefusalView({ agentFeatures: [], chainStatus: { running: true, rolledBack } })).toBeNull();
  });
  it('nothing to say with no refusal and no rollback', () => {
    expect(chainRefusalView({ agentFeatures: ['chain-retry'], chainStatus: { running: true } })).toBeNull();
    expect(chainRefusalView({ chainStatus: null })).toBeNull();
  });
});

describe('ChainRefusedHint (26.3)', () => {
  it('27.2: the button asks first (the 409 forecast: node, window), and only the confirmation sends the retry', async () => {
    const asked = Object.assign(new Error('409'), {
      response: {
        status: 409,
        data: { error: 'CHAIN_RESTART_REQUIRED', nodes: [{ id: 'n1', name: 'ru-01', action: 'restart', rollback: true }], estimatedDropSeconds: 5, rollbackWindowSeconds: 60 },
      },
    });
    const post = vi.spyOn(api, 'post').mockRejectedValueOnce(asked).mockResolvedValue({ data: { ok: true } });
    renderWithProviders(<ChainRefusedHint node={withRetry} />);
    expect(screen.getByText(/does not try this chain config again: bind: address already in use/)).toBeTruthy();
    fireEvent.click(screen.getByText('Retry the chain config'));
    await waitFor(() => expect(screen.getByText('Retry and restart')).toBeTruthy());
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]![0]).toBe('/api/nodes/n1/chain/retry');
    expect(post.mock.calls[0]![1]).toEqual({ key: 'all' });
    expect(screen.getByText(/ru-01: connections through it drop for about 5 s.*within 60 s/)).toBeTruthy();
    expect(screen.getByText(/cascades that pass through it drop/)).toBeTruthy();
    fireEvent.click(screen.getByText('Retry and restart'));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1]![1]).toEqual({ key: 'all', confirmChainRestart: true });
  });
  it('28.2: a forecast of `none`: says nothing restarts, no word about the other cascades, a plain confirm button', async () => {
    const asked = Object.assign(new Error('409'), {
      response: {
        status: 409,
        data: { error: 'CHAIN_RESTART_REQUIRED', nodes: [{ id: 'n1', name: 'ru-01', action: 'none', rollback: true }], estimatedDropSeconds: 5, rollbackWindowSeconds: 60 },
      },
    });
    const post = vi.spyOn(api, 'post').mockRejectedValueOnce(asked).mockResolvedValue({ data: { ok: true } });
    renderWithProviders(<ChainRefusedHint node={withRetry} />);
    fireEvent.click(screen.getByText('Retry the chain config'));
    await waitFor(() => expect(screen.getByText(/will not restart, the agent only takes the refusal off/)).toBeTruthy());
    expect(screen.queryByText(/cascades that pass through it/)).toBeNull();
    expect(screen.queryByText(/drop for about/)).toBeNull();
    const confirm = screen.getByText('Take the refusal off').closest('button')!;
    expect(confirm.getAttribute('style') ?? '').not.toMatch(/red/);
    fireEvent.click(confirm);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1]![1]).toEqual({ key: 'all', confirmChainRestart: true });
  });
  it('28.2: the manual hint says to save the cascade or restart the agent after deleting the file', () => {
    renderWithProviders(<ChainRefusedHint node={{ id: 'n1', agentFeatures: ['chain-rollback-2'], chainStatus: { running: true, refused } }} />);
    expect(screen.getByText(/chain\.refused on the node and save the cascade or restart the agent/)).toBeTruthy();
  });
  it('without the feature: the hint about deleting chain.refused, no button', () => {
    renderWithProviders(<ChainRefusedHint node={{ id: 'n1', agentFeatures: ['chain-rollback-2'], chainStatus: { running: true, refused } }} />);
    expect(screen.getByText(/delete \/etc\/iceslab-node\/chain\/chain\.refused/)).toBeTruthy();
    expect(screen.queryByText('Retry the chain config')).toBeNull();
  });
  it('renders nothing for a node with no refusal', () => {
    renderWithProviders(<ChainRefusedHint node={{ id: 'n1', agentFeatures: ['chain-retry'], chainStatus: { running: true } }} />);
    expect(screen.queryByText(/does not try this chain config/)).toBeNull();
    expect(screen.queryByText('Retry the chain config')).toBeNull();
  });
});

describe('ChainRestartQuestion (26.3)', () => {
  it('promises the rollback only for nodes whose agent has it', () => {
    renderWithProviders(
      <ChainRestartQuestion
        asked={{ seconds: 5, rollbackSeconds: 45, nodes: [{ id: 'a', name: 'ru-01', action: 'restart', rollback: true }, { id: 'b', name: 'old-01', action: 'restart', rollback: false }] }}
      />,
    );
    expect(screen.getByText(/ru-01: connections through it drop for about 5 s.*puts the previous one back \(within 45 s\)/)).toBeTruthy();
    expect(screen.getByText(/old-01: connections.*no rollback.*stays/)).toBeTruthy();
  });
});
