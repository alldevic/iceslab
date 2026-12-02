import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

/**
 * A setting the container never receives is not a setting.
 *
 * This has now bitten three times, always the same way: the knob exists in the
 * config schema, in `.env.production.example` and in the code that reads it, but
 * the passthrough line in `docker-compose.prod.yml` is missing. The operator
 * fills it in, nothing happens, and there is nothing to debug because the
 * feature simply believes it is disabled.
 *
 *   - HONEY_USER_TOKENS: honey-token requests fell through to the normal
 *     subscription handler (found 2026-05-12, see the comment in the compose
 *     file).
 *   - WEBHOOK_URLS / WEBHOOK_SECRET: the whole outbound event bus was dead in
 *     production - not one delivery was even attempted (found 2026-08-10 while
 *     field-testing webhooks).
 *   - SUBSCRIPTION_PUBLIC_URL / SUBSCRIPTION_PATH_PREFIX: /sub could not be
 *     moved to its own domain or off its default path (found in the same pass).
 *
 * So the compose file is checked against the schema mechanically. Adding a key
 * to the schema without a passthrough now fails here rather than in someone's
 * production.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

/**
 * Keys the panel declares but does NOT consume, and which therefore have no
 * business reaching the panel container.
 *
 * It is EMPTY on purpose: it used to hold six pre-profile `XRAY_*` keys excused
 * as "read by the node agent, not by us", which kept dead schema entries alive.
 * They were removed from the schema outright. An entry here is a claim about
 * the CURRENT split, not a place to park a key that turned out to do nothing.
 */
const NOT_PANEL_SETTINGS = new Set<string>([]);

function schemaKeys(): string[] {
  const src = readFileSync(resolve(repoRoot, 'apps/panel-backend/src/config.ts'), 'utf8');
  // Schema entries are `  NAME: z...` at two-space indent inside the object.
  return [...src.matchAll(/^ {2}([A-Z][A-Z0-9_]*):\s*z/gm)].map((m) => m[1]!);
}

function composeEnvKeys(): Set<string> {
  const src = readFileSync(resolve(repoRoot, 'docker-compose.prod.yml'), 'utf8');
  return new Set([...src.matchAll(/^\s+([A-Z][A-Z0-9_]*):\s/gm)].map((m) => m[1]!));
}

describe('docker-compose.prod.yml passes every panel setting through', () => {
  it('has a line for each key the config schema declares', () => {
    const declared = schemaKeys().filter((k) => !NOT_PANEL_SETTINGS.has(k));
    const passed = composeEnvKeys();
    const missing = declared.filter((k) => !passed.has(k));

    expect(
      missing,
      `These settings exist in the schema but never reach the container, so an ` +
        `operator setting them in .env.production gets silence:\n  ${missing.join('\n  ')}\n` +
        `Add a "KEY: \${KEY:-default}" line to the backend service in ` +
        `docker-compose.prod.yml, or list it in NOT_PANEL_SETTINGS if the panel ` +
        `genuinely does not consume it.`,
    ).toEqual([]);
  });

  // Guards the guard: if the extraction ever stops matching (a formatting change
  // in either file), the test above would pass vacuously with an empty list.
  it('actually finds the keys it compares', () => {
    expect(schemaKeys().length).toBeGreaterThan(20);
    expect(composeEnvKeys().size).toBeGreaterThan(20);
    expect(schemaKeys()).toContain('WEBHOOK_URLS');
    expect(composeEnvKeys()).toContain('DATABASE_URL');
  });
});

// 19.15 item 1: PANEL_PUBLIC_IP6 has to reach the container whichever compose
// file runs the panel, and the operator has to find it in the env example.
describe('PANEL_PUBLIC_IP6 is passed through and documented', () => {
  it.each(['docker-compose.prod.yml', 'docker-compose.ghcr.yml'])('%s passes it blank-able', (file) => {
    const src = readFileSync(resolve(repoRoot, file), 'utf8');
    expect(src).toMatch(/^\s+PANEL_PUBLIC_IP6: \$\{PANEL_PUBLIC_IP6:-\}\s*$/m);
  });

  it('.env.production.example lists it', () => {
    const src = readFileSync(resolve(repoRoot, '.env.production.example'), 'utf8');
    expect(src).toMatch(/^PANEL_PUBLIC_IP6=$/m);
  });
});

// 20.1: the fork's switches reach the container from the ready-made images too,
// not only from the source build.
describe('the fork switches are passed through by both compose files', () => {
  const keys = [
    'CLIENT_PORTAL_URL',
    'EXT_VPTECH_POOL_ENABLED',
    'EXT_VPTECH_POOL_ANSIBLE_PLAYBOOK',
    'EXT_VPTECH_POOL_ANSIBLE_INVENTORY',
    'EXT_VPTECH_POOL_ANSIBLE_BIN',
    'PANEL_PUBLIC_IP6',
    'REMNAWAVE_COMPAT_ENABLED',
    'GEO_SELF_HOST',
    'GEO_KEEP_VERSIONS',
  ];
  it.each(['docker-compose.prod.yml', 'docker-compose.ghcr.yml'])('%s', (file) => {
    const src = readFileSync(resolve(repoRoot, file), 'utf8');
    for (const k of keys) expect(src, k).toMatch(new RegExp(`^\\s+${k}: \\$\\{${k}:-`, 'm'));
  });
});

// 21.2 A: the backend's memory limit and heap cap are .env.production values in
// both compose files, with the base's former fixed numbers as the defaults.
describe('the backend memory limit comes from the env', () => {
  it.each(['docker-compose.prod.yml', 'docker-compose.ghcr.yml'])('%s', (file) => {
    const src = readFileSync(resolve(repoRoot, file), 'utf8');
    expect(src).toMatch(/^\s+mem_limit: \$\{BACKEND_MEM_LIMIT:-768m\}\s*$/m);
    expect(src).toMatch(/^\s+NODE_OPTIONS: \$\{BACKEND_NODE_OPTIONS:---max-old-space-size=512\}\s*$/m);
  });

  it('.env.production.example documents both keys', () => {
    const src = readFileSync(resolve(repoRoot, '.env.production.example'), 'utf8');
    expect(src).toMatch(/^# BACKEND_MEM_LIMIT=768m$/m);
    expect(src).toMatch(/^# BACKEND_NODE_OPTIONS=--max-old-space-size=512$/m);
  });
});
