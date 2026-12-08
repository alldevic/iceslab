import { describe, it, expect } from 'vitest';
import { refusedChainRestart } from './cascades';

const err = (status: number, data: unknown) => ({ response: { status, data } });

describe('refusedChainRestart (23.5)', () => {
  it('reads the nodes and the estimate of a CHAIN_RESTART_REQUIRED 409', () => {
    expect(
      refusedChainRestart(err(409, { error: 'CHAIN_RESTART_REQUIRED', nodes: [{ id: 'a', name: 'ru-01' }, { id: 'b', name: 'nl-01' }], estimatedDropSeconds: 5 })),
    ).toEqual({ nodes: [{ id: 'a', name: 'ru-01', action: 'restart' }, { id: 'b', name: 'nl-01', action: 'restart' }], seconds: 5, rollbackSeconds: 45 });
  });
  it('25.3: reads restart or stop per node, moved, and the rollback window', () => {
    expect(
      refusedChainRestart(
        err(409, {
          error: 'CHAIN_RESTART_REQUIRED',
          nodes: [{ id: 'a', name: 'ru-01', action: 'stop' }, { id: 'b', name: 'nl-01', action: 'restart', moved: true }],
          estimatedDropSeconds: 5,
          rollbackWindowSeconds: 90,
        }),
      ),
    ).toEqual({
      nodes: [{ id: 'a', name: 'ru-01', action: 'stop' }, { id: 'b', name: 'nl-01', action: 'restart', moved: true }],
      seconds: 5,
      rollbackSeconds: 90,
    });
  });
  it('is null for another code, another status, or no body', () => {
    expect(refusedChainRestart(err(409, { error: 'ENTRY_NODES_DROPPED' }))).toBeNull();
    expect(refusedChainRestart(err(400, { error: 'CHAIN_RESTART_REQUIRED', nodes: [] }))).toBeNull();
    expect(refusedChainRestart(new Error('x'))).toBeNull();
  });
});
