import { describe, it, expect } from 'vitest';
import {
  addBackup,
  appendPosition,
  backupLinkInputs,
  defaultBackupCell,
  MAX_BACKUPS,
  movePosition,
  renumberBackups,
  toPositionInputs,
  type PositionDraft,
} from './cascadeForm';

/** 23.3: backup links of a step in the edit screen's draft and payload. */
const pos = (over: Partial<PositionDraft> = {}): PositionDraft => ({
  key: 1,
  nodeIds: ['a'],
  entryProtocol: 'xray',
  linkProtocol: 'vless',
  ...over,
});

describe('backup links of a step', () => {
  it('the default is the OTHER transport: TCP primary gets hy2, UDP primary gets vless', () => {
    expect(defaultBackupCell('vless')).toBe('hy2');
    expect(defaultBackupCell('shadowsocks')).toBe('hy2');
    expect(defaultBackupCell('hy2')).toBe('vless');
    expect(defaultBackupCell('tuic')).toBe('vless');
  });

  it('adds up to three, each with the port the server will derive (24000 + 10 * rank + step)', () => {
    let list = addBackup(null, 'vless', 1);
    list = addBackup(list, 'vless', 1);
    list = addBackup(list, 'vless', 1);
    expect(list.map((b) => b.port)).toEqual([24011, 24021, 24031]);
    expect(addBackup(list, 'vless', 1)).toHaveLength(MAX_BACKUPS);
  });

  it('removing renumbers the ports', () => {
    const list = addBackup(addBackup(null, 'vless', 0), 'vless', 0);
    expect(renumberBackups([list[1]!], 0).map((b) => b.port)).toEqual([24010]);
  });

  it('the payload carries the list only after an edit, without ports', () => {
    const untouched = pos({ backupLinks: [{ linkProtocol: 'hy2', linkParams: null, port: 24010 }] });
    expect(toPositionInputs([untouched])[0]).not.toHaveProperty('backupLinks');
    const edited = { ...untouched, backupTouched: true };
    expect(toPositionInputs([edited])[0]!.backupLinks).toEqual([{ linkProtocol: 'hy2' }]);
    // A server that does not speak the field: nothing is sent, touched or not.
    expect(toPositionInputs([pos({ backupTouched: true })])[0]).not.toHaveProperty('backupLinks');
  });

  it('a tuic backup keeps its congestion knob', () => {
    expect(backupLinkInputs([{ linkProtocol: 'tuic', linkParams: { congestion: 'cubic' }, port: 24010 }])).toEqual([
      { linkProtocol: 'tuic', linkParams: { congestion: 'cubic' } },
    ]);
  });

  it('a new transit says "no backups" out loud and a moved position brings its list', () => {
    const base = [pos({ key: 1, backupLinks: [{ linkProtocol: 'hy2', linkParams: null, port: 24010 }] }), pos({ key: 2, backupLinks: null })];
    expect(toPositionInputs(appendPosition(base, 3))[2]!.backupLinks).toEqual([]);
    const moved = movePosition(base, 0, 1);
    // The position that took number 0 is key 2 (no list), key 1 now stands at 1 and sends its own.
    expect(toPositionInputs(moved)[1]!.backupLinks).toEqual([{ linkProtocol: 'hy2' }]);
  });
});
