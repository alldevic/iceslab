import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderChainConfig } from './chain.config.js';
import { prodEntryInput, prodExitInput } from './chain.prod-shape.input.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '__testdata__');

/**
 * 25.4: without a backup link the chain of the production shape (s1 entry -> s2 exit, one direction d1, vless +
 * REALITY on 24000, camouflage www.cloudflare.com, `out-d0` a urltest over `[out-d1]`) is rendered BYTE FOR BYTE as
 * the code of commit 51fc3d9c rendered it. The fixtures were taken by running `renderChainConfig` of 51fc3d9c, in a
 * temporary git worktree of that commit, on the input in `chain.prod-shape.input.ts` and writing
 * `JSON.stringify(config)` (compact, as the config is pushed). Do not retake them from the current code: a change
 * here is a change of what a node of the old fleet restarts its chain for.
 */
describe('chain of the production shape against 51fc3d9c', () => {
  for (const [role, input] of [
    ['entry', prodEntryInput],
    ['exit', prodExitInput],
  ] as const) {
    it(`the ${role} renders the bytes 51fc3d9c rendered`, () => {
      const want = readFileSync(join(DIR, `chain-prod-shape-51fc3d9c.${role}.json`), 'utf8');
      expect(JSON.stringify(renderChainConfig(input))).toBe(want);
    });
  }

  it('is the shape the name says: Auto over d1 alone, REALITY on www.cloudflare.com', () => {
    const entry = JSON.parse(readFileSync(join(DIR, 'chain-prod-shape-51fc3d9c.entry.json'), 'utf8')) as {
      outbounds: { tag: string; outbounds?: string[]; tls?: { server_name?: string } }[];
    };
    expect(entry.outbounds.find((o) => o.tag === 'out-d0')?.outbounds).toEqual(['out-d1']);
    expect(entry.outbounds.find((o) => o.tag === 'out-d1')?.tls?.server_name).toBe('www.cloudflare.com');
  });
});
