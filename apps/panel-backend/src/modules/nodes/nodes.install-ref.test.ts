import { describe, expect, it, vi } from 'vitest';

/**
 * A-270: the command follows the version the panel reports, whatever it is.
 * The version reader is replaced here, so this file says the same thing on a
 * release, on a candidate and on develop after the tag (X.Y.Z-rc.N+dev).
 */
const version = { current: '0.3.0-rc.1' };
const commit = { current: null as string | null };
vi.mock('../system/system.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../system/system.service.js')>()),
  readCurrentVersion: () => version.current,
  readCurrentCommit: () => commit.current,
}));

const { panelInstallCommand } = await import('./nodes.service.js');

const firstLine = (v: string, sha: string | null = null) => {
  version.current = v;
  commit.current = sha;
  return panelInstallCommand({ panelUrl: 'https://p', token: 't', engines: [], panelIp: '198.51.100.7', acmeEmail: '' }).split('\n')[0];
};

describe('the install command by the panel version (A-270)', () => {
  it('a candidate installs its own tag', () => {
    expect(firstLine('0.3.0-rc.1')).toBe(
      'ICESLAB_NODE_REF=v0.3.0-rc.1 bash <(curl -fsSL https://raw.githubusercontent.com/alldevic/iceslab/v0.3.0-rc.1/scripts/install-iceslab-node.sh) \\',
    );
  });

  it('develop after the tag, X.Y.Z-rc.N+dev, installs from the fallback branch (omega)', () => {
    expect(firstLine('0.3.0-rc.1+dev')).toBe(
      'bash <(curl -fsSL https://raw.githubusercontent.com/alldevic/iceslab/omega/scripts/install-iceslab-node.sh) \\',
    );
  });

  it('a final installs its own tag', () => {
    expect(firstLine('0.3.0')).toBe(
      'ICESLAB_NODE_REF=v0.3.0 bash <(curl -fsSL https://raw.githubusercontent.com/alldevic/iceslab/v0.3.0/scripts/install-iceslab-node.sh) \\',
    );
  });

  // 25.6 (review of the m24 transition, item 6): "Refresh bootstrap" on a panel
  // of this fork (0.3.1+omega, no tag) pointed at the moving `omega`.
  const SHA = '0123456789abcdef0123456789abcdef01234567';
  it('a build with no tag installs the commit the panel was built from', () => {
    expect(firstLine('0.3.1+omega', SHA)).toBe(
      `ICESLAB_NODE_REF=${SHA} bash <(curl -fsSL https://raw.githubusercontent.com/alldevic/iceslab/${SHA}/scripts/install-iceslab-node.sh) \\`,
    );
  });

  it('a build whose commit is unknown keeps the fallback branch', () => {
    expect(firstLine('0.3.1+omega', null)).toBe(
      'bash <(curl -fsSL https://raw.githubusercontent.com/alldevic/iceslab/omega/scripts/install-iceslab-node.sh) \\',
    );
  });

  it('a release tag wins over the commit', () => {
    expect(firstLine('0.3.0', SHA)).toContain('ICESLAB_NODE_REF=v0.3.0 ');
  });
});

describe('readCurrentCommit', () => {
  it('takes a 40-hex ICESLAB_COMMIT and nothing else', async () => {
    const { readCurrentCommit } = await vi.importActual<typeof import('../system/system.service.js')>('../system/system.service.js');
    const was = process.env.ICESLAB_COMMIT;
    try {
      process.env.ICESLAB_COMMIT = ` ${'AB'.repeat(20)}\n`;
      expect(readCurrentCommit()).toBe('ab'.repeat(20));
      for (const bad of ['', 'main', 'abc123', 'g'.repeat(40), '$(reboot)'.padEnd(40, 'a')]) {
        process.env.ICESLAB_COMMIT = bad;
        expect(readCurrentCommit()).toBeNull();
      }
      delete process.env.ICESLAB_COMMIT;
      expect(readCurrentCommit()).toBeNull();
    } finally {
      if (was === undefined) delete process.env.ICESLAB_COMMIT;
      else process.env.ICESLAB_COMMIT = was;
    }
  });
});
