import { describe, it, expect } from 'vitest';
import { newLinkCred } from './cascade.config.js';
import {
  renderChainConfig,
  CHAIN_BACKUP_TOLERANCE_MS,
  CHAIN_PROBE_INTERVAL,
  CHAIN_PROBE_TOLERANCE_MS,
} from './chain.config.js';
import { chainProbeOf } from './chain-probe-settings.js';
import { UpdateSettingsSchema } from '../settings/settings.schemas.js';

/**
 * 23.3: the probe settings default to the constants the chain has always used
 * (bytes unchanged), a group with a backup takes its own tolerance, and the
 * clash_api exists only beside such a group.
 */
describe('chain probe settings', () => {
  const leg = async (tag: number) => ({ tag, host: 'nl.example.com', cred: await newLinkCred('vless', 24000) });
  const pool = async () => ({
    role: 'entry' as const,
    socksPassword: 'pw',
    directionTags: [1],
    out: [await leg(1), { ...(await leg(1)), host: 'de.example.com' }],
  });

  it('absent, empty and explicit-default settings render the same bytes', async () => {
    const base = await pool();
    const plain = JSON.stringify(renderChainConfig(base));
    expect(JSON.stringify(renderChainConfig({ ...base, probe: {} }))).toBe(plain);
    expect(
      JSON.stringify(
        renderChainConfig({
          ...base,
          probe: { interval: CHAIN_PROBE_INTERVAL, toleranceMs: CHAIN_PROBE_TOLERANCE_MS },
        }),
      ),
    ).toBe(plain);
    expect(plain).not.toContain('interrupt_exist_connections');
    expect(plain).not.toContain('clash_api');
  });

  it('the operator\'s interval and tolerance reach a group without a backup', async () => {
    const cfg = renderChainConfig({ ...(await pool()), probe: { interval: '30s', toleranceMs: 80 } }) as {
      outbounds: { tag: string; interval?: string; tolerance?: number }[];
    };
    const g = cfg.outbounds.find((o) => o.tag === 'out-d1')!;
    expect([g.interval, g.tolerance]).toEqual(['30s', 80]);
  });

  it('a group with a backup takes the backup tolerance (300 by default) and interrupts', async () => {
    const base = await pool();
    const backup = { ...(await leg(1)), cred: await newLinkCred('hy2', 24010), backup: { rank: 1, of: 0 } };
    const render = (probe?: object) =>
      renderChainConfig({ ...base, out: [...base.out, backup], clashSecret: 's', ...(probe ? { probe } : {}) }) as {
        outbounds: { tag: string; tolerance?: number; interrupt_exist_connections?: boolean }[];
        experimental?: unknown;
      };
    const g = render().outbounds.find((o) => o.tag === 'out-d1')!;
    expect([g.tolerance, g.interrupt_exist_connections]).toEqual([CHAIN_BACKUP_TOLERANCE_MS, true]);
    expect(render({ backupToleranceMs: 120, toleranceMs: 10 }).outbounds.find((o) => o.tag === 'out-d1')!.tolerance).toBe(120);
    expect(render().experimental).toBeDefined();
    // No secret, no clash_api: the block is the service's to ask for.
    const noSecret = renderChainConfig({ ...base, out: [...base.out, backup] }) as { experimental?: unknown };
    expect(noSecret.experimental).toBeUndefined();
  });

  it('reads the three keys and ignores what it cannot read', () => {
    expect(chainProbeOf([])).toBeUndefined();
    expect(
      chainProbeOf([
        { key: 'chainProbeInterval', value: '2m' },
        { key: 'chainProbeTolerance', value: 0 },
        { key: 'chainBackupTolerance', value: 500 },
      ]),
    ).toEqual({ interval: '2m', toleranceMs: 0, backupToleranceMs: 500 });
    expect(
      chainProbeOf([
        { key: 'chainProbeInterval', value: '0s' },
        { key: 'chainProbeTolerance', value: -1 },
        { key: 'chainBackupTolerance', value: 'x' },
      ]),
    ).toBeUndefined();
  });

  it('the settings schema takes the three keys and refuses what the chain cannot read', () => {
    expect(
      UpdateSettingsSchema.parse({ chainProbeInterval: '30s', chainProbeTolerance: 80, chainBackupTolerance: null }),
    ).toMatchObject({ chainProbeInterval: '30s', chainProbeTolerance: 80, chainBackupTolerance: null });
    for (const bad of [{ chainProbeInterval: '0s' }, { chainProbeInterval: '1 minute' }, { chainBackupTolerance: -1 }, { chainProbeTolerance: 5001 }]) {
      expect(UpdateSettingsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
