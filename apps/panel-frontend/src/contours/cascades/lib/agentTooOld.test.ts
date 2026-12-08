import { describe, expect, it } from 'vitest';
import ru from '@/i18n/locales/ru';
import en from '@/i18n/locales/en';
import { agentTooOldRefusal, portTakenKey, refusedLinkPorts } from './cascadeForm';

const say = (dict: Record<string, unknown>) => (key: string, opts: Record<string, string> = {}) => {
  const name = key.split('.')[1];
  const cascadeEdit = (dict as { cascadeEdit: Record<string, string> }).cascadeEdit;
  return (cascadeEdit[name!] ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => opts[k] ?? '');
};
const refusal = (data: unknown, status = 409) => ({ response: { status, data } });

describe('CHAIN_AGENT_TOO_OLD on the cascade screen (24.4)', () => {
  const err = refusal({
    error: 'CHAIN_AGENT_TOO_OLD',
    nodes: [
      { nodeName: 'nl-01', features: [], noData: true },
      { nodeName: 'ru-01', features: ['chain-rollback'], noData: false },
    ],
  });

  it('is said in both languages with the node list and the --upgrade hint', () => {
    const ruText = agentTooOldRefusal(err, say(ru as never))!;
    const enText = agentTooOldRefusal(err, say(en as never))!;
    expect(ruText).toContain('nl-01: данных ещё нет');
    expect(ruText).toContain('ru-01: агент сообщает chain-rollback');
    expect(ruText).toContain('--upgrade');
    expect(enText).toContain('nl-01: no data yet');
    expect(enText).toContain('ru-01: the agent reports chain-rollback');
    expect(enText).toContain('--upgrade');
  });

  it('is null for any other error, and for no error at all', () => {
    expect(agentTooOldRefusal(null, say(en as never))).toBeNull();
    expect(agentTooOldRefusal(refusal({ error: 'CELL_NOT_CARRIED' }), say(en as never))).toBeNull();
    expect(agentTooOldRefusal(refusal({ error: 'CHAIN_AGENT_TOO_OLD', nodes: [] }, 400), say(en as never))).toBeNull();
  });
});

describe('the port refusal names who holds the port (24.4)', () => {
  it('reads the holder and picks the words for it; no holder is a profile as before', () => {
    const ports = refusedLinkPorts(
      refusal({
        error: 'LINK_PORT_IN_USE',
        conflicts: [
          { nodeName: 'n', port: 24010, transport: 'udp', profileName: 'hysteria-auth', holder: 'core-service' },
          { nodeName: 'n', port: 24010, transport: 'udp', profileName: 'other', holder: 'cascade' },
          { nodeName: 'n', port: 24000, transport: 'tcp', profileName: 'p' },
        ],
      }),
    )!;
    expect(ports.map(portTakenKey)).toEqual([
      'cascadeCreate.legPortTakenService',
      'cascadeCreate.legPortTakenCascade',
      'cascadeCreate.legPortTaken',
    ]);
    for (const dict of [ru, en] as unknown as { cascadeCreate: Record<string, string> }[]) {
      for (const c of ports) expect(dict.cascadeCreate[portTakenKey(c).split('.')[1]!]).toBeTruthy();
    }
  });
});
