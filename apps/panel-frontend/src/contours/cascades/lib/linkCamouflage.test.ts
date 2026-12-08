import { describe, expect, it } from 'vitest';
import { linkCamouflageDraft, linkCamouflagePatch } from '@/contours/cascades/lib/cascadeForm';

describe('linkCamouflagePatch: цель маскировки уходит в PUT только при правке (23.1)', () => {
  const stored = { serverName: 'www.samsung.com' };

  it('не менялась или сервер поля не знает: ключа нет', () => {
    expect(linkCamouflagePatch('www.samsung.com', stored)).toEqual({});
    expect(linkCamouflagePatch('', null)).toEqual({});
    expect(linkCamouflagePatch(undefined, stored)).toEqual({});
    expect(linkCamouflagePatch('www.apple.com', undefined)).toEqual({});
  });

  it('новое имя ставит, пустое снимает, регистр и пробелы не в счёт', () => {
    expect(linkCamouflagePatch(' WWW.Apple.com ', stored)).toEqual({ linkCamouflage: { serverName: 'www.apple.com' } });
    expect(linkCamouflagePatch('', stored)).toEqual({ linkCamouflage: null });
    expect(linkCamouflagePatch('www.apple.com', null)).toEqual({ linkCamouflage: { serverName: 'www.apple.com' } });
  });

  it('черновик: пусто = по умолчанию, undefined = поля нет у сервера', () => {
    expect(linkCamouflageDraft(null)).toBe('');
    expect(linkCamouflageDraft(stored)).toBe('www.samsung.com');
    expect(linkCamouflageDraft(undefined)).toBeUndefined();
  });
});
