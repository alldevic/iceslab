import { withClient } from './pgutil.js';

/** Test support: the customer's s1 as the old fork stored it: the inbounds of build-panel.py LAYOUT, the bridge flag, one cascade to s2. */
export const S1: Array<[name: string, protocol: string, engine: string | null, port: number]> = [
  ['setka-reality-xhttp', 'xray', null, 443],
  ['setka-cascade-raw', 'xray', null, 8443],
  ['setka-tuic-s1', 'tuic', null, 2087],
  ['setka-hysteria2-s1', 'hysteria', 'singbox', 2096],
  ['setka-anytls-s1', 'anytls', null, 8444],
  ['setka-shadowtls-s1', 'shadowtls', null, 8445],
  ['setka-wireguard-s1', 'wireguard', null, 51820],
  ['setka-amneziawg-s1', 'amneziawg', null, 1234],
];
const ID = (k: number, n: number): string => `${String(k).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** s1 (flagged) and s2; one cascade s1 -> s2 with `directions` directions. */
export async function seedS1(url: string, directions: number): Promise<void> {
  await withClient(url, async (c) => {
    for (const [n, name, flag] of [[1, 's1', true], [2, 's2', false]] as const) {
      await c.query(
        `INSERT INTO nodes (id, name, address, status, heartbeat_secret, protocol, singbox_engine, hardening, updated_at) VALUES ($1, $2, $3, 'online', '\\x5102030405060708090a0b0c0d0e0f10', 'xray', false, $4::jsonb, now())`,
        [ID(1, n), name, `198.51.100.${n}`, flag ? '{"egressPolicy":[],"bridgeNonXrayInbounds":true}' : '{"fail2ban":true}'],
      );
    }
    let i = 0;
    for (const [name, protocol, engine, port] of S1) {
      i++;
      await c.query(`INSERT INTO profiles (id, name, protocol, config, enabled, engine) VALUES ($1, $2, $3, '{}', true, $4)`, [ID(2, i), name, protocol, engine]);
      await c.query(`INSERT INTO profile_node_bindings (id, profile_id, node_id, port, enabled) VALUES ($1, $2, $3, $4, true)`, [ID(3, i), ID(2, i), ID(1, 1), port]);
    }
    // what s2 carries is not asked about: only the flagged node counts
    await c.query(`INSERT INTO profiles (id, name, protocol, config, enabled, engine) VALUES ($1, 'setka-mtproto', 'mtproto', '{}', true, 'mtproto')`, [ID(2, 99)]);
    await c.query(`INSERT INTO profile_node_bindings (id, profile_id, node_id, port, enabled) VALUES ($1, $2, $3, 2083, true)`, [ID(3, 99), ID(2, 99), ID(1, 2)]);
    await c.query(`INSERT INTO cascades (id, name, enabled, updated_at, mode, next_direction_tag) VALUES ($1, 'setka-cascade', true, now(), 'chain', $2)`, [ID(4, 1), directions + 1]);
    await c.query(`INSERT INTO cascade_positions (id, cascade_id, "position", entry_protocol, link_protocol) VALUES ($1, $2, 0, 'xray', 'xray')`, [ID(5, 1), ID(4, 1)]);
    await c.query(`INSERT INTO cascade_position_nodes (position_id, node_id) VALUES ($1, $2)`, [ID(5, 1), ID(1, 1)]);
    for (let d = 1; d <= directions; d++) {
      await c.query(`INSERT INTO cascade_directions (id, cascade_id, tag, country_code, label) VALUES ($1, $2, $3, 'NL', $4)`, [ID(6, d), ID(4, 1), d, `Сетка ${d}`]);
      await c.query(`INSERT INTO cascade_direction_nodes (direction_id, node_id) VALUES ($1, $2)`, [ID(6, d), ID(1, 2)]);
      await c.query(`INSERT INTO cascade_links (id, cascade_id, from_node_id, to_node_id, direction_tag, protocol, config) VALUES ($1, $2, $3, $4, $5, 'xray', '{"port":4443,"uuid":"11111111-1111-4111-8111-111111111111"}')`, [ID(7, d), ID(4, 1), ID(1, 1), ID(1, 2), d]);
    }
  });
}

