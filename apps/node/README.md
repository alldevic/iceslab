# Iceslab Node Agent

Single static Go binary that runs on each VPS hosting proxy cores.

## Configuration

The agent reads the following environment variables.

### Core (required)

| Var | Default | Description |
|---|---|---|
| `NODE_PAYLOAD` | required | Base64url-encoded JSON blob issued by the panel on `POST /api/nodes`. Contains the agent's mTLS cert + key and the panel CA. |
| `NODE_HOST` | `::` where the host takes IPv4 on it too, else `0.0.0.0` | Listen address for the panel-facing mTLS HTTPS server, and the default for every core inbound. An explicit value wins. |
| `NODE_PORT` | `1337` | Listen port for the mTLS HTTPS server. |

### IPv6 egress check

The agent checks whether an outbound IPv6 connection works from this node, and every core that leaves by IPv6 (xray, shadowsocks, sing-box) does so only when the node has a global address AND the check passed. The result is cached for a minute and reported in `/healthz` as `ipv6.egress`. The check runs only on a node that has a global IPv6 address.

| Var | Default | Description |
|---|---|---|
| `IPV6_EGRESS_PROBE_TARGETS` | `[2606:4700:4700::1111]:443,[2001:4860:4860::8888]:443` | Comma-separated `host:port` list the agent dials over an IPv6 socket (an IPv6 literal goes in brackets). Defaults: the Cloudflare and Google public resolvers, port 443. Any one connection succeeding is enough. Change it to addresses your network can reach if it blocks these. Empty means the default. |

### Hysteria

Release note (18.5): the address family of hysteria's outbound is no longer `/etc/gai.conf` for the whole host. The agent writes `outbounds: direct: mode` into hysteria's config: `"64"` (IPv6 first) where the node's IPv6 egress check passed, `"46"` (IPv4 first, what the old line did) otherwise. `bootstrap-hysteria.sh` no longer touches `gai.conf`. On nodes installed earlier, the `precedence ::ffff:0:0/96  100` line it wrote stays: it is not removed automatically because the file is shared by the whole host; delete it by hand if nothing else needs it.

| Var | Default | Description |
|---|---|---|
| `HYSTERIA_BINARY` | (none) | Path to `hysteria` executable. Empty means callback-only mode (no subprocess; Hysteria runs as a separate systemd unit). |
| `HYSTERIA_CONFIG` | (none) | Path to Hysteria YAML config. Used in subprocess mode and also when the server runs as a separate systemd unit (`ApplyInbound` rewrites this file). |
| `HYSTERIA_AUTH_HOST` | `127.0.0.1` | Bind host for the local `/auth` callback that Hysteria's `auth.type: http` calls. |
| `HYSTERIA_AUTH_PORT` | `9000` | Bind port for the local `/auth` callback. |
| `HYSTERIA_HOSTNAME` | (none) | Public FQDN used for ACME (Let's Encrypt http-01) cert issuance. Required for `ApplyInbound` to render `config.yaml`. |
| `HYSTERIA_ACME_EMAIL` | (none) | Contact address Let's Encrypt uses for renewal warnings. Required for `ApplyInbound` to render. |
| `HYSTERIA_LISTEN_PORT` | `443` | Public UDP port hysteria listens on. |
| `HYSTERIA_SERVICE_UNIT` | (none) | systemd unit to `systemctl restart` after `ApplyInbound` rewrites the config (e.g. `hysteria-server.service`). Empty means write file but skip restart. |

### Xray

The Xray adapter registers only when `XRAY_REALITY_PRIVATE_KEY` is set. Without the private key the inbound config would be invalid, so the adapter is skipped cleanly on single-protocol nodes.

| Var | Default | Description |
|---|---|---|
| `XRAY_REALITY_PRIVATE_KEY` | (enables adapter) | x25519 private key. Generate with `xray x25519`. |
| `XRAY_REALITY_SHORT_IDS` | (none, required) | Comma-separated REALITY shortIds (e.g. `abc123,def456`). Adding or removing rebuilds the inbound. |
| `XRAY_REALITY_SERVER_NAMES` | `www.cloudflare.com` | Comma-separated SNI values clients may claim. |
| `XRAY_REALITY_DEST` | `www.cloudflare.com:443` | TLS handshake target the inbound forwards mismatched probes to. |
| `XRAY_PORT` | `443` | TCP port the Xray inbound listens on. |
| `XRAY_BINARY` | (none) | Path to `xray` executable. Empty means config-only mode (writes `config.json` but doesn't spawn xray). |
| `XRAY_API_PORT` | `8080` | Loopback port for the gRPC StatsService inbound. The adapter shells out to `xray api statsquery -server 127.0.0.1:<port>` to read and drain per-user byte counters every poll. Always binds 127.0.0.1; never expose externally. |
| `XRAY_CONFIG` | `/etc/xray/config.json` | Path the adapter writes the generated config to. |

### Shadowsocks

Shares the xray binary, auto-registers when `XRAY_BINARY` is set. Stays inert until the panel pushes an `ApplyInbound` with a method, then spawns its own xray subprocess on a separate config and listen port.

| Var | Default | Description |
|---|---|---|
| `SHADOWSOCKS_CONFIG` | `/etc/xray/shadowsocks.json` | Path for the SS-specific xray config (separate from the VLESS one). |
| `SHADOWSOCKS_PORT` | `8388` | TCP port the SS inbound listens on (historic SS default). |
| `SHADOWSOCKS_API_PORT` | `8081` | Loopback port for the gRPC StatsService. Set one above `XRAY_API_PORT` (8080) to avoid conflict if both run on the same node. Always binds 127.0.0.1. |
| `SHADOWSOCKS_METHOD` | (none) | Cipher pre-seed. Empty means wait for first ApplyInbound. Valid: `2022-blake3-aes-{128,256}-gcm`, `2022-blake3-chacha20-poly1305`, `chacha20-ietf-poly1305`, `aes-{128,256}-gcm`. |

Per-user password is `user.xrayUuid` (no separate credential).

### NaiveProxy

NaiveProxy multi-user mode requires a custom Caddy build with the `klzgrad/forwardproxy@naive` plugin (the upstream `naive` standalone is single-tenant only). Run the bootstrap script once per VPS:

```bash
sudo bash apps/node/scripts/bootstrap-naive.sh
```

Installs Go if missing, then xcaddy, then compiles `/usr/local/bin/caddy-naive` with the forward_proxy plugin linked in. Re-run periodically to keep the Chromium-coupled TLS fingerprint fresh; NaiveProxy upstream bumps the Chromium baseline roughly every 30 days.

### AmneziaWG

Before the agent can manage AmneziaWG inbounds, the host needs the `amneziawg` kernel module and `awg` / `awg-quick` userspace tools. Bootstrap script as root:

```bash
sudo bash apps/node/scripts/bootstrap-amneziawg.sh
```

Installs the upstream PPA (Ubuntu/Debian only), pulls `amneziawg`, `amneziawg-tools`, `amneziawg-dkms`, then verifies the kernel module loads. On DKMS failure (ARM containers, custom kernels) the script prints the userspace `amneziawg-go` fallback path; throughput drops from kernel-native (~92 Mbps) to userspace (~33 Mbps) but the inbound still works.

### Where a core's files come from

`bootstrap-xray.sh`, `-singbox.sh`, `-hysteria.sh`, `-mtg.sh`, `-mtprotoproxy.sh` and `-mieru.sh` take the pinned release from the
panel first: the panel image carries every release of the manifest, and a bootstrap asks it at the `panelUrl` and
with the `heartbeatToken` of this node's payload (`NODE_PAYLOAD` in `/etc/iceslab-node/env`). xray's
`install-release.sh` comes the same way. The sha256 check against the pin is the same whichever source delivered
the file, and a mismatch is final (GitHub is not tried next).

| `ICESLAB_CORE_SOURCE` (installer: `--core-source`) | |
|---|---|
| `panel` (default) | the panel first; GitHub, with a warning, when the panel is unreachable, older than the channel, or does not carry the file |
| `panel-only` | the panel or nothing: the bootstrap fails with the reason |
| `github` | GitHub only, the panel is not asked |

The panel address must be `https://`; `ICESLAB_CORE_ALLOW_HTTP=1` accepts an `http://` panel (a bare-IP install).
This covers the cores' files only: the installer script, Go, the agent's sources, AmneziaWG and naive still come
from outside. The update command on the node page honours the same variable
(`sudo env ICESLAB_CORE_SOURCE=panel-only ... bash .../bootstrap-<core>.sh --restart-agent`).

## Build

```bash
cd apps/node
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=$(git describe --tags --always)" -o iceslab-node .
```

The `-X main.version` part is the version the agent reports to the panel: a
release tag, or the short commit between releases. Without it the agent says
`dev`. The installer builds it the same way.

## Updating the agent without cutting the cascade

```bash
sudo bash <(curl -fsSL .../install-iceslab-node.sh) --upgrade
```

Builds the new agent, replaces `/usr/local/bin/iceslab-node` and restarts the
agent; `/etc/iceslab-node`, the unit, the firewall and the cores are left alone
(`--upgrade --engines singbox` also re-runs the named cores' bootstraps). The
cascade chain (its own sing-box) is not part of that restart:

- it runs in a transient systemd scope (`iceslab-chain-*.scope`), not in the
  agent's cgroup, with its log in `/etc/iceslab-node/chain/chain.log` and its
  identity (pid, start time, sha256 of its config) in `chain/chain.pid`;
- the restarted agent adopts it when the command line is its own
  (`<sing-box> run -c /etc/iceslab-node/chain/config.json`), the start time
  matches the record and the config's sha256 equals the pushed block's. Nothing
  is restarted and the connections riding the cascade stay up. Another config
  stops the old process and starts a new one; a dead process is started; an
  adopted process that exits is restarted (2 s growing to a minute);
- `systemctl stop iceslab-node` stops the agent only. To take the chain down:
  `systemctl stop 'iceslab-chain-*.scope'` (`--reset` and `--uninstall` do);
- other cores are unchanged: they live in the agent's cgroup and stop with it;
- the first upgrade from an agent older than 23.6 restarts the chain once. If
  `systemd-run --scope` does not work on the node the agent says so in its log
  and the chain dies with the agent, as before.

## Run

```bash
NODE_PAYLOAD="$(cat payload.b64)" ./iceslab-node
```

## Endpoints

All endpoints require panel mTLS client cert (`tls.RequireAndVerifyClientCert`).

| Method | Path | Notes |
|---|---|---|
| GET  | `/healthz`     | Returns `{ status, cores: [{name, running}] }`. `status: 'degraded'` if any adapter unhealthy. |
| POST | `/addUser`     | Fan-out to all registered adapters. |
| POST | `/removeUser`  | Fan-out to all registered adapters. |
| GET  | `/stats`       | Aggregated counters across adapters. |

Per-adapter behaviour:

- Hysteria - `AddUser` updates the in-memory password→user map; client reconnects authenticate via the local `/auth` callback. No subprocess restart.
- Xray - `AddUser` rewrites `config.json` and restarts the xray subprocess (~1s downtime per mutation). Live management via gRPC `proxyman.HandlerService.AlterInbound` is on the roadmap.
