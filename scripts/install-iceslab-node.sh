#!/usr/bin/env bash
# Iceslab node-agent one-command installer.
#
# What it does:
#   1. Verifies Go + git (installs them on Ubuntu/Debian if missing)
#   2. Clones repo into $ICESLAB_NODE_DIR (default /opt/iceslab-node)
#   3. Builds the static node-agent binary -> /usr/local/bin/iceslab-node
#   4. Writes /etc/iceslab-node/env with NODE_PAYLOAD and the install flags
#   5. Runs the bootstrap of every core the node gets (--engines, plus the
#      core of --protocol), the same apps/node/scripts/bootstrap-<core>.sh the
#      panel's "how to install" runs on a live node. Each one installs its core
#      and writes its own block of the env (and its unit, where it has one), so
#      the installer keeps no copy of any of that:
#        xray, shadowsocks            -> bootstrap-xray.sh (SS2022 runs in xray)
#        tuic, anytls, shadowtls      -> bootstrap-singbox.sh
#        hysteria                     -> bootstrap-hysteria.sh (+ hysteria.service)
#        amneziawg                    -> bootstrap-amneziawg.sh (DKMS module + tools)
#        naive                        -> bootstrap-naive.sh (xcaddy + plugin)
#        mtproto                      -> bootstrap-mtg.sh (9seconds/mtg)
#        mtprotoproxy                 -> bootstrap-mtprotoproxy.sh (alexbers/mtprotoproxy; only
#                                        by this name: mtproto stays mtg. It opens NO firewall
#                                        port, open the port of the profile's inbound yourself)
#        wireguard                    -> bootstrap-wireguard.sh (wireguard-tools; upstream WireGuard
#                                        next to AmneziaWG, its own interface and config)
#        mieru                        -> bootstrap-mieru.sh (enfein/mieru, mita.service)
#      Optional agent env, not written by default: IPV6_EGRESS_PROBE_TARGETS, the
#      comma list of host:port ([ipv6]:port) the agent dials over IPv6 to decide
#      whether the node leaves by IPv6 (default: Cloudflare and Google resolvers,
#      port 443, any one is enough). Set it in the env file and restart iceslab-node.
#   6. Drops a systemd unit at /etc/systemd/system/iceslab-node.service
#   7. Enables + starts the service, waits for it to be active
#
# The cores are a set, none of them the main one (what the panel emits, one
# core too):
#   --engines xray,hysteria,singbox
# The order means nothing, and the set may be empty: with no --engines and no
# --protocol only the agent goes on (env, mTLS, its unit, ufw for its port),
# its cores added later from the node page. The older spellings still work: --protocol <p> adds
# the core <p> runs on (shadowsocks runs on xray; tuic, anytls and shadowtls on
# singbox), so a command an older panel printed installs what it always did;
# --with-singbox adds singbox. Install flags follow the core they belong to:
# --hysteria-* act when hysteria is in the set, --xray-reality-* when xray is.
#
# Usage (as root). Recommended: bootstrap-token flow (single command, no
# manual file transfer needed):
#
#   bash <(curl -fsSL .../install-iceslab-node.sh) \
#     --panel-url https://panel.example.com \
#     --bootstrap bs_AbC123dEf456 \
#     --engines xray
#
# Get the bootstrap token + ready-made command by clicking "Create node"
# in the panel UI: the modal shows a copy-pastable single-liner. Token is
# valid 15 min, single-use; if it expires, click "Refresh bootstrap" in
# the panel UI to mint a new one.
#
# Security note: `--bootstrap <tok>` exposes the token in /proc/<pid>/cmdline
# for the lifetime of the install (any local unprivileged process can read
# it). For shared VPS or audit-logged hosts, write the token to a 0600 file
# and pass `--bootstrap-file /path/to/token` instead, so the token never
# enters argv. Convention matches --payload-file.
#
# === ONE-COMMAND PROTOCOL SETUP ===
#
# For a fully-configured node (node-agent + protocol server + systemd unit
# + ACME cert) pass per-protocol flags. Otherwise install-iceslab-node.sh installs
# the binaries and you have to drop config files manually.
#
# Hysteria 2: the agent writes its config and gets its certificate on the
# panel's first push (ACME for the domain below; a node on an IP gets the
# panel's self-signed one). Nothing is started here (E34):
#   bash <(curl -fsSL .../install-iceslab-node.sh) \
#     --panel-url https://panel.example.com \
#     --bootstrap bs_xxx \
#     --engines hysteria \
#     --hysteria-domain hy2-01.example.com
#   # Optional: --hysteria-email you@your-domain   (the ACME account's
#   #             contact; an example.* or localhost address is refused).
#   # Optional: --hysteria-port-range 20000-50000   (port-hopping;
#   #             defeats RU TSPU UDP/443 throttle. Pass "" to disable.)
#   # --hysteria-masquerade-url / --hysteria-obfs-password are still accepted
#   # and do nothing: masquerade and obfuscation come from the panel's profile.
#
# Xray, pre-fill REALITY env so adapter starts immediately. Get keypair
# from the inbound creation form (panel UI: Inbounds > Create > Generate):
#   bash <(curl -fsSL .../install-iceslab-node.sh) \
#     --panel-url https://panel.example.com \
#     --bootstrap bs_xxx \
#     --engines xray \
#     --xray-reality-private-key sI_p9bg-7cy... \
#     --xray-reality-short-ids abc123 \
#     --xray-reality-server-names www.cloudflare.com \
#     --xray-reality-dest www.cloudflare.com:443
#   # Optional: --xray-port 443
#   # The private key alone is enough to pre-fill (short ids may be empty). Any
#   # --xray-* flag without xray among the cores, or without the private key,
#   # is refused by name before the bootstrap token is spent.
#
# AmneziaWG / NaiveProxy / Shadowsocks / MTProto / Mieru: these protocols
# take no install-time flags; they start idle and wait for the panel to push
# inbound config via applyInbounds. Set protocol-specific fields (domain,
# email, masquerade, etc.) on the panel-side Profile via the admin UI.
#
# === ZASHCHITA (hardening, probe-resistance) ===
#
# Optional, protocol-independent. Emitted by the panel's node "Zashchita"
# wizard; all default off (a node without them installs identically):
#   --harden-ufw            rate-limit SSH (ufw limit) + tighten the firewall
#   --fail2ban              install + enable fail2ban with an sshd jail
#   --ssh-allowlist <csv>   lock SSH to these IP/CIDRs only (comma-list)
#   --ssh-port <port>       the port sshd listens on, default 22. Every SSH
#                           rule of the firewall and the fail2ban jail use it;
#                           the port this session arrived on (SSH_CONNECTION)
#                           is allowed as well, so ufw cannot cut it. Pass it if
#                           you moved sshd: ufw would open a port sshd is not on.
#   --panel-ip <ip|cidr>    allow only this address (or comma-list; IPv4 and
#                           IPv6 alike, 2001:db8::5 or 2001:db8::/32) to reach
#                           the agent's mTLS port. Without it the port is open
#                           to the whole internet: mTLS turns everyone away,
#                           but the handshakes still cost CPU and the cert
#                           names what this box is. Give it the panel's IP.
#   --realistic-fallback    record REALISTIC_FALLBACK=1 in the node env so the
#                           agent serves a real-looking fallback on probe
# Example:
#   bash <(curl -fsSL .../install-iceslab-node.sh) \
#     --panel-url https://panel.example.com --bootstrap bs_xxx --protocol xray \
#     --harden-ufw --fail2ban --ssh-allowlist 203.0.113.4,10.0.0.0/8
#
# Other flags:
#   --port <n>              the port the agent listens on (default 1337).
#   --core-source <s>       where the cores' files come from (env ICESLAB_CORE_SOURCE):
#                             panel       the panel first, GitHub when it cannot serve
#                                         the file (default);
#                             panel-only  the panel or nothing: a core it cannot serve
#                                         fails, GitHub is not tried;
#                             github      GitHub only, the panel is not asked.
#                           The panel is asked at the address and with the token of
#                           the payload (https only; ICESLAB_CORE_ALLOW_HTTP=1 allows
#                           an http panel); the sha256 check is the same either way.
#                           Only the cores' files and xray's install-release.sh come
#                           from the panel: this script, Go, the agent's sources,
#                           AmneziaWG and naive still come from outside.
#   -h, --help              print this header and exit (no root, nothing touched).
#
# Alternative flows (file-based, for air-gapped or self-hosted gist setups):
#   bash <(curl -fsSL .../install-iceslab-node.sh) --protocol xray --payload-file /tmp/payload.b64
#   bash <(curl -fsSL .../install-iceslab-node.sh) --protocol xray --payload "@/tmp/payload.b64"
#
# No core named at all: the agent alone, the cores added later from the node
# page. Without --payload/--bootstrap it asks for the payload (accepts
# `@/path/to/file` syntax):
#   bash <(curl -fsSL .../install-iceslab-node.sh)
#
# Don't paste the raw payload string into the terminal directly. Linux
# TTY canonical-mode truncates pastes at 4096 bytes; real payloads are ~6-7
# KB, so the tail gets silently dropped and the node fails with a confusing
# `json unmarshal: unexpected end of JSON input`.
#
# Re-runnable. Existing /etc/iceslab-node/env is preserved unless --payload
# (or --payload-file or --bootstrap) is given again.
#
# === RE-INSTALL / UNINSTALL ===
#
# When the panel is rebuilt, deleted-and-recreated, or you've registered the
# node fresh in the panel UI, the old server cert on the VPS won't validate
# against the new panel CA. Two flags handle this:
#
#   bash <(curl -fsSL .../install-iceslab-node.sh) --reset \
#     --panel-url ... --bootstrap ... --protocol ...
#     # wipes prior state silently, then installs fresh
#
#   bash <(curl -fsSL .../install-iceslab-node.sh) --uninstall
#     # a clean machine: stops the agent and every core, takes each core off
#     # with its bootstrap's --remove, then removes the unit, binary,
#     # /etc/iceslab-node, /opt/iceslab-node and the UFW allow-rules: the
#     # agent's $NODE_PORT/tcp and the protocols' open 443/tcp, 443/udp, 80/tcp
#     # and 1234/udp (a rule that names a source address is left alone), but
#     # not /etc/fail2ban/jail.local, which is the operator's. ufw's forward
#     # policy, which an AmneziaWG install sets, is not restored.
#     # Left on the machine: the packages the installer took from the
#     # distribution (git, curl, ufw, unzip, wireguard-tools, fail2ban and the
#     # AmneziaWG build tools), Go in /usr/local/go with its links in
#     # /usr/local/bin, ufw itself (still enabled) with its SSH rule, so access
#     # is not lost, and any rule of yours.
#     # Ends with "Removed: agent, ...; kept: ...".
#     # Add --keep-cores to leave the cores on the machine (the old behaviour);
#     # their protocol rules stay too then.
#
# Without either flag, an existing install triggers an interactive prompt.
#
# === UPGRADE IN PLACE ===
#
#   bash <(curl -fsSL .../install-iceslab-node.sh) --upgrade
#     # replaces the agent binary (built from the checkout of ICESLAB_NODE_REF)
#     # and restarts the agent, nothing else: /etc/iceslab-node (env, mTLS keys,
#     # the stored push, firewall-rules), the unit, the firewall and the cores
#     # stay as they are, and it needs no payload or bootstrap token. The
#     # agent's restart DOES cut the clients' connections to the node's own
#     # cores (xray, hysteria, ...: they are the agent's children and restart
#     # with it) for 2-4 s. Only the cascade chain (its own sing-box process, in
#     # a systemd scope of its own) keeps running through the restart and is
#     # adopted by the new agent. Cores are not
#     # touched unless named: --upgrade --engines singbox,xray runs those cores'
#     # bootstraps (the panel's own core versions are the node page's business).
#     # The previous binary is kept as /usr/local/bin/iceslab-node.prev. The
#     # upgrade counts as done when the agent writes its restore marker
#     # (/run/iceslab-node/restore.json, within UPGRADE_VERIFY_SEC, 120 s) with
#     # no core that was up before listed as not started, and then, for ~30 s,
#     # the unit stays active, its NRestarts does not grow and the agent's port
#     # answers; if it does not, the previous binary is put back and the agent
#     # restarted (an agent from before 23.6 also has the chain's scope stopped
#     # first), and the installer exits non-zero. To go back by hand: systemctl stop
#     # iceslab-node; systemctl stop 'iceslab-chain-*.scope'; cp -p
#     # /usr/local/bin/iceslab-node.prev /usr/local/bin/iceslab-node;
#     # systemctl start iceslab-node.
#     # Stopping the agent on its own (systemctl stop iceslab-node) leaves the
#     # chain running too; --reset and --uninstall stop it.
#     # One exception, once: an agent older than this feature keeps its chain in
#     # its own cgroup, so the FIRST upgrade from such an agent restarts the
#     # chain with it (the installer says so). Later upgrades do not.

set -euo pipefail

log()  { printf '\033[1;34m[iceslab-node]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[fail]\033[0m %s\n' "$*" >&2; exit 1; }
ok()   { printf '\033[1;32m  ✓\033[0m %s\n' "$*"; }

INSTALL_START_TS=$(date +%s)
LAST_STEP_TS=$INSTALL_START_TS
LAST_STEP_LABEL="(pre-flight)"

fmt_duration() {
  local total=$1
  local m=$((total / 60))
  local s=$((total % 60))
  if [[ "$m" -gt 0 ]]; then
    printf '%dm%02ds' "$m" "$s"
  else
    printf '%ds' "$s"
  fi
}
elapsed_total() { fmt_duration "$(( $(date +%s) - INSTALL_START_TS ))"; }
elapsed_step()  { fmt_duration "$(( $(date +%s) - LAST_STEP_TS ))"; }

STEP_N=0
STEP_TOTAL=8
step() {
  if [[ "$STEP_N" -gt 0 ]]; then
    printf '\033[2m       step %d done in %s\033[0m\n' "$STEP_N" "$(elapsed_step)"
  fi
  STEP_N=$((STEP_N + 1))
  LAST_STEP_TS=$(date +%s)
  LAST_STEP_LABEL="$*"
  printf '\n\033[1;36m[%d/%d]\033[0m \033[1m%s\033[0m  \033[2m(+%s total)\033[0m\n' \
    "$STEP_N" "$STEP_TOTAL" "$*" "$(elapsed_total)"
}

on_error() {
  local exit_code=$?
  local line_no=$1
  local cmd=$2
  printf '\n\033[1;31m✗ install-iceslab-node.sh failed\033[0m\n' >&2
  printf '  Step:    [%d/%d] %s\n' "$STEP_N" "$STEP_TOTAL" "$LAST_STEP_LABEL" >&2
  printf '  Where:   %s line %d\n' "${BASH_SOURCE[0]:-script}" "$line_no" >&2
  printf '  Command: %s\n' "$cmd" >&2
  printf '  Exit:    %d\n' "$exit_code" >&2
  printf '  Step time:  %s\n' "$(elapsed_step)" >&2
  printf '  Total time: %s\n' "$(elapsed_total)" >&2
  printf '\n' >&2
  if [[ -r /tmp/install-node.log ]]; then
    printf '  Last 30 log lines (/tmp/install-node.log):\n' >&2
    tail -60 /tmp/install-node.log \
      | grep -v -E '^(✗ install-iceslab.*failed|  (Step|Where|Command|Exit|Step time|Total time|Last [0-9]+ log lines|  Re-run with):|    )' \
      | tail -30 \
      | sed "s/^/    /" >&2
    printf '\n' >&2
  fi
  printf '  Re-run with the same flags; install is idempotent.\n' >&2
  exit "$exit_code"
}
trap 'on_error $LINENO "$BASH_COMMAND"' ERR

banner() {
  printf '\n'
  printf '\033[1;36m  ___ ___ ___ ___  _      _   ___\n'
  printf ' |_ _/ __| __/ __|| |    /_\\ | _ )\n'
  printf '  | | (__| _|\\__ \\| |__ / _ \\| _ \\\n'
  printf ' |___\\___|___|___/|____/_/ \\_\\___/\033[0m  node-agent\n'
  printf '\n'
  printf '  v0.3.1  ·  github.com/alldevic/iceslab\n'
  printf '\n'
}

# --help prints this file's own header and leaves, before anything else: no
# root, no handover (so no network), no lock, no apt. The arguments are only
# looked at, not taken: the handover below passes them on as they came. A script
# that is a pipe ($0 is /dev/fd/N under `bash <(curl ...)`) cannot be read back,
# so there --help goes on to the handover, which runs a copy that is a file.
print_help() { grep '^#' "$0" | sed 's/^# \?//'; }
if [[ -f "$0" ]]; then
  for _arg in "$@"; do
    case "$_arg" in -h|--help) print_help; exit 0 ;; esac
  done
fi

ICESLAB_NODE_REPO=${ICESLAB_NODE_REPO:-https://github.com/alldevic/iceslab.git}
ICESLAB_NODE_REF=${ICESLAB_NODE_REF:-omega}
# Exported, so the installer handed over to installs exactly the ref it was
# fetched for, whatever its own default is.
export ICESLAB_NODE_REF

# ───── The installer of the version being installed ─────
# The panel prints this script's URL on main (a v0.2.1 panel always did),
# and main moves on: on 27.10 main carried the v0.3.0-rc.1 installer while
# the default checkout was still v0.2.1, so a node got one version's steps
# over another version's tree, and the e-mail a v0.2.1 panel prints was
# refused by a check v0.2.1 never had. When ICESLAB_NODE_REF names another
# version than this script's own, the script of THAT ref runs instead,
# before anything is touched here (the bootstrap token included).
#
# A ref that is not a tag (main, develop, a commit) is handed over as well:
# the script of that branch or commit installs that branch or commit. Its
# own check (ICESLAB_NODE_REF_SHA) runs there, on the environment it
# inherits. $0 is /dev/fd/N under `bash <(curl ...)`, so the script is
# always fetched, never read back from itself.
#
# ICESLAB_SCRIPT_REF is the tag this script is released with, not the
# default ref above: it moves with every tag (RELEASING §4b), the default
# moves only with a final. The same function is in install-iceslab.sh
# (apps/node/installer_handover_test.go holds the two together).
ICESLAB_SCRIPT_REF="v0.3.1"

# handover_to_ref <ref> <repo url> <path in repo> [args...]: exec that ref's
# copy of <path> with the same arguments and environment, once
# (ICESLAB_HANDOVER marks the second run). Stdin stays the terminal: exec
# keeps every descriptor. A copy that cannot be fetched stops the install
# here, in words: running this version over that tree is what this prevents.
handover_to_ref() {
  local ref="$1" repo="$2" path="$3" owner_name url tmp
  shift 3
  [[ -n "${ICESLAB_HANDOVER:-}" || "$ref" == "$ICESLAB_SCRIPT_REF" ]] && return 0
  owner_name="${repo%/}"
  owner_name="${owner_name%.git}"
  if [[ ! "$owner_name" =~ ^https://github\.com/([^/]+/[^/]+)$ ]]; then
    fail "This installer is $ICESLAB_SCRIPT_REF and you asked for $ref from $repo, which is not a GitHub repository it can fetch $path from. Run $path from $ref of that repository, or set ICESLAB_HANDOVER=off to run this one over it."
  fi
  url="https://raw.githubusercontent.com/${BASH_REMATCH[1]}/${ref}/${path}"
  tmp="$(mktemp "${TMPDIR:-/tmp}/iceslab-installer.XXXXXX")" || fail "cannot create a temp file for the $ref installer"
  if ! curl -fsSL --proto '=https' --retry 3 -o "$tmp" "$url"; then
    rm -f "$tmp"
    fail "This installer is $ICESLAB_SCRIPT_REF and you asked for $ref, but its installer could not be fetched from $url. Check the ref, or run that installer yourself. Nothing was changed."
  fi
  if [[ "$(head -c 2 "$tmp")" != '#!' ]]; then
    rm -f "$tmp"
    fail "$url is not an installer script. Nothing was changed."
  fi
  log "Handing over to the installer of $ref ($url)"
  export ICESLAB_HANDOVER="$ref"
  exec bash "$tmp" "$@"
}
handover_to_ref "$ICESLAB_NODE_REF" "$ICESLAB_NODE_REPO" scripts/install-iceslab-node.sh "$@"

# ───── Concurrency + apt lock hygiene ─────
# Definitions only down to the flag parser: root, banner, the flock against
# concurrent runs and the wait for a running apt come after it (-1 below), so
# --help, a typo in a flag and a refused value cost nothing on any host. apt's
# own wait (DPkg::Lock::Timeout) goes on every apt call, and wait_for_apt
# waits for a running apt before the first one.

APT_OPTS=(-o "DPkg::Lock::Timeout=300" -o "Dpkg::Options::=--force-confold" -o "Dpkg::Options::=--force-confdef")
APT_ENV=(env DEBIAN_FRONTEND=noninteractive APT_LISTCHANGES_FRONTEND=none)

# apt's locks, and why this installer never deletes one.
#
# 26.09 on ru-01: every --uninstall printed four
# "stale apt lock ... removing" lines on a machine where apt never ran. These
# four files exist on every Debian/Ubuntu for good; apt and dpkg lock them with
# fcntl (F_SETLK) on an open descriptor, not by creating them. The old check
# called a file "stale" when `fuser` named no holder, and on a machine without
# psmisc `fuser` does not exist, so every file read as unheld and was deleted,
# a running unattended-upgrades' included: a second apt then takes a fresh
# file, and two package managers write /var/lib/dpkg at once.
#
# A lock file nobody holds needs no removing: an fcntl lock dies with its
# process, a crashed apt leaves nothing locked. So the files are never touched.
# What is done instead: wait while apt or dpkg runs (APT_WAIT_SECONDS, default
# 300), fail in words if it outlasts that, and only on a quiet machine finish
# what a crashed dpkg left half-configured.
APT_LOCKS="/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock"
APT_WAIT_SECONDS="${APT_WAIT_SECONDS:-300}"

# apt_busy: why apt is busy, or nothing when it is not. Any one of three is
# enough: a package-manager process, a lock `lslocks` lists (util-linux, on
# every such system; it sees fcntl locks, which `flock -n` does not), a holder
# `fuser` names where psmisc is installed.
#
# unattended-upgrades by its command line, not by name: the kernel cuts a name
# to 15 characters, and `unattended-upgr` is also unattended-upgrade-shutdown
# --wait-for-signal, which idles on every stock Ubuntu for as long as the
# machine is up. Matched by name, it kept every install waiting its 300 s and
# failing (25.10, a stock Ubuntu with automatic updates on). The real run is
# `.../unattended-upgrade` with nothing after the name but arguments.
apt_busy() {
  local p locks f holders
  for p in apt apt-get aptitude dpkg; do
    if pgrep -x "$p" >/dev/null 2>&1; then
      printf '%s is running' "$p"
      return 0
    fi
  done
  if pgrep -f '(^|[/ ])unattended-upgrade( |$)' >/dev/null 2>&1; then
    printf 'unattended-upgrade is running'
    return 0
  fi
  locks="$(lslocks -n -o PATH 2>/dev/null || true)"
  for f in $APT_LOCKS; do
    if grep -qxF "$f" <<<"$locks"; then
      printf '%s is locked' "$f"
      return 0
    fi
    if command -v fuser >/dev/null 2>&1 && [[ -e "$f" ]]; then
      holders="$(fuser "$f" 2>/dev/null || true)"
      if [[ -n "${holders// /}" ]]; then
        printf '%s is held by pid%s' "$f" "$holders"
        return 0
      fi
    fi
  done
  return 0
}

wait_for_apt() {
  local why waited=0
  why="$(apt_busy)"
  [[ -z "$why" ]] && { dpkg --configure -a >/dev/null 2>&1 || true; return 0; }
  log "apt is busy ($why), waiting up to ${APT_WAIT_SECONDS}s"
  while [[ -n "$why" ]]; do
    if (( waited >= APT_WAIT_SECONDS )); then
      fail "apt busy ($why) for ${APT_WAIT_SECONDS}s; retry later, once it has finished (the lock files are left alone on purpose)"
    fi
    sleep 5
    waited=$((waited + 5))
    why="$(apt_busy)"
  done
  dpkg --configure -a >/dev/null 2>&1 || true
}

# apt_update: `apt-get update`, waiting out the lock DPkg::Lock::Timeout does
# not cover. That option is for dpkg's locks; /var/lib/apt/lists/lock, the one
# `apt-get update` takes first, fails at once (rc 100, "Could not get lock") when
# unattended-upgrades holds it on a fresh cloud image. Only a lock message is
# retried, for APT_LOCK_WAIT_SECS (300) at most, one log line per retry; any
# other failure comes back at once, unchanged. Copied in
# apps/node/scripts/lib/node-env.sh for the bootstraps: this script runs from
# `curl | bash`, before a checkout exists.
apt_update() {
  # The budget and the pause are defaulted HERE, not beside the function: an
  # unset value would make the comparison true on the first pass and the retry
  # a no-op. `|| rc=$?` keeps a failing apt from ending a `set -e` script here.
  local out rc started=$SECONDS budget=${APT_LOCK_WAIT_SECS:-300} pause=${APT_LOCK_RETRY_SECS:-5}
  while :; do
    rc=0
    out=$("${APT_ENV[@]}" apt-get "${APT_OPTS[@]}" update -y 2>&1) || rc=$?
    if (( rc == 0 )); then
      printf '%s\n' "$out"
      return 0
    fi
    if [[ "$out" != *"Could not get lock"* && "$out" != *"Unable to lock"* ]] ||
       (( SECONDS - started >= budget )); then
      printf '%s\n' "$out" >&2
      return "$rc"
    fi
    printf 'apt is locked by another process, waiting: %s\n' \
      "$(printf '%s' "$out" | grep -m1 -i 'lock' || true)" >&2
    sleep "$pause"
  done
}

ICESLAB_NODE_DIR=${ICESLAB_NODE_DIR:-/opt/iceslab-node}
# ICESLAB_NODE_REPO and ICESLAB_NODE_REF are set above, before the handover.

# ───── Cores ─────
#
# Every core, its pin, its checksum and its download live in its bootstrap
# (apps/node/scripts/bootstrap-<core>.sh), generated from the version manifest
# (packages/shared/src/core-versions.ts). This installer carries no pin block
# and downloads no core itself: the hysteria copy it kept here (upstream's
# install_server.sh plus its own pin) went with --engines, and hysteria now goes
# on through bootstrap-hysteria.sh like every other core.

# apply_core_versions_from_payload <agent binary>
# The panel resolves the node's intent (Node.coreVersions) into the payload's
# coreVersions block: the release of every core, with its files and sha256s.
# The freshly built agent turns that into env pairs for THIS machine's arch
# (`iceslab-node core-env`), and each pair becomes the default for the
# bootstrap script that reads it. Three sources, in order of strength:
#   an explicit pair in the operator's env    wins, left exactly as it is;
#   the payload's pair                        otherwise;
#   the script's own generated pin block      when neither says anything.
# A pair is taken whole or not at all, because a script takes no version
# without its checksum.
#
# Nothing here fails the install. A checkout older than the panel may build an
# agent that knows no `core-env`, or not the component the panel sent: that is
# a warning, and the script installs its own pin.
apply_core_versions_from_payload() {
  local bin="$1" out key value prefix a b
  [[ -n "${PAYLOAD:-}" ]] || return 0
  if ! out=$(printf '%s' "$PAYLOAD" | env -u NODE_PAYLOAD "$bin" core-env); then
    warn "this agent cannot read the panel's core versions (checkout older than the panel?); every core gets its script's own pin"
    return 0
  fi
  declare -A from_payload=()
  while IFS='=' read -r key value; do
    [[ -n "$key" ]] || continue
    case "$key" in
      XRAY_VERSION|XRAY_SHA256|SINGBOX_VERSION|SINGBOX_SHA256|HYSTERIA_VERSION|HYSTERIA_SHA256|\
      MTG_VERSION|MTG_SHA256|MTPROTOPROXY_VERSION|MTPROTOPROXY_SHA256|MIERU_VERSION|MIERU_SHA256|\
      AWG_MODULE_TAG|AWG_MODULE_SHA|AWG_TOOLS_TAG|AWG_TOOLS_SHA)
        from_payload[$key]="$value" ;;
      *) warn "the panel names $key, which this installer does not know; that core keeps its script's own pin" ;;
    esac
  done <<<"$out"

  for prefix in XRAY SINGBOX HYSTERIA MTG MTPROTOPROXY MIERU AWG_MODULE AWG_TOOLS; do
    case "$prefix" in
      AWG_*) a="${prefix}_TAG"; b="${prefix}_SHA" ;;
      *)     a="${prefix}_VERSION"; b="${prefix}_SHA256" ;;
    esac
    [[ -n "${from_payload[$a]:-}" && -n "${from_payload[$b]:-}" ]] || continue
    if [[ -n "${!a:-}" || -n "${!b:-}" ]]; then
      log "core versions: $a/$b set in the environment, the panel's choice is not used"
      continue
    fi
    export "$a=${from_payload[$a]}" "$b=${from_payload[$b]}"
    log "core versions: ${a}=${from_payload[$a]} from the panel"
  done
}

# Empty means "the agent decides": `::` where the host takes IPv4 on it too,
# else 0.0.0.0 (the agent's own default). A value from the environment is
# written as given and wins.
NODE_HOST=${NODE_HOST:-}
# Default moved to 1337 (2026-05-21). The old 8443 is the canonical
# HTTPS-alt port and the first thing every bot probes after 443. 1337
# stays out of standard scanner profiles and frees 8443 for actual
# user-protocol bindings (xray-on-8443 is a common Cloudflare-friendly
# fallback). Old installs are not migrated automatically: their
# node.address in DB is still :8443 and the systemd unit is still :8443.
# Operators on existing nodes can leave as-is or re-bootstrap with
# `--reset --port 1337` to align with the new default.
NODE_PORT=${NODE_PORT:-1337}

PROTOCOL=""
ENGINES_ARG=""
ENGINES_GIVEN=0   # --engines was passed at all, even as ''
WITH_SINGBOX=0
PAYLOAD=""
PANEL_URL=""
BOOTSTRAP_TOKEN=""
RESET=0
UPGRADE=0
UNINSTALL=0
KEEP_CORES=0
# UFW lock-down. When set, only this IP/CIDR (or comma-list) is allowed to
# reach :NODE_PORT. Without it the mTLS port is open to the whole internet:
# mTLS rejects everyone, but bots still spend our CPU on TLS handshakes and
# the agent leaks "I'm Iceslab" via the cert SAN.
PANEL_IP=""

# Zashchita (hardening): probe-resistance toggles pushed from the panel's
# node "Zashchita" wizard. Each maps 1:1 to a key in nodes.hardening (jsonb).
# All default off so a node without hardening installs byte-identically.
#   --harden-ufw         : rate-limit SSH (`ufw limit`), tighten the firewall
#                          beyond the default per-protocol allows.
#   --fail2ban           : install + enable fail2ban with an sshd jail (bans
#                          IPs that brute-force SSH; raises probe/scan cost).
#   --ssh-allowlist <csv>: comma-list of IP/CIDR; locks the SSH port to these
#                          only instead of world-open. Mirrors the --panel-ip loop.
#   --realistic-fallback : record REALISTIC_FALLBACK=1 into the node env so the
#                          agent serves a real-looking fallback site on probe
#                          instead of a bare reset (active-probe resistance).
HARDEN_UFW=0
FAIL2BAN=0
REALISTIC_FALLBACK=0
SSH_ALLOWLIST=""   # comma-list of IP/CIDR; empty = keep the SSH port world-open
#   --ssh-port <port>    : the port sshd listens on (default 22). Every SSH rule
#                          of the firewall block and the fail2ban jail use it, so
#                          they cannot disagree. The port this session arrived
#                          on (SSH_CONNECTION) is allowed as well.
SSH_PORT="${SSH_PORT:-22}"
# --core-source: see the header. Read by lib/node-env.sh in every bootstrap.
ICESLAB_CORE_SOURCE="${ICESLAB_CORE_SOURCE:-panel}"

# Hysteria 2 (only used when hysteria is a core): the domain and e-mail its
# ACME certificate is asked for, written to the agent's env (core_flags_env);
# the agent renders the config on the panel's first push (E34). The masquerade
# and obfs flags are accepted for old commands and unused: the profile says.
HY_DOMAIN=""
HY_EMAIL=""
HY_MASQUERADE_URL=""
HY_OBFS_PASSWORD=""
# Port-hopping. iptables NAT-REDIRECT for a UDP port range so clients can
# rotate destination ports per connection (mport=START-END in the URI).
# Defeats RU TSPU / IR / CN fixed-port UDP/443 throttle. The default range
# is wide enough to give clients room without colliding with common service
# ports. Admin can narrow or widen via flag. The range here must be a
# superset of any per-profile range emitted in the panel, otherwise the
# hysteria. Set up by bootstrap-hysteria.sh, which reads it as
# HYSTERIA_PORT_RANGE.
HY_PORT_RANGE="20000-50000"

# Xray REALITY inbound params (only used when xray is a core). When the
# required ones are passed, they're written into /etc/iceslab-node/env so
# the node-agent's xray adapter spawns a REALITY listener at startup.
# Without these flags the Xray adapter stays disabled until the admin edits
# the env file manually (panel will auto-push these later).
XR_PRIVATE_KEY=""
XR_SHORT_IDS=""
XR_SERVER_NAMES="www.cloudflare.com"
XR_DEST="www.cloudflare.com:443"
XR_PORT="443"
# Which of the --xray-* flags were passed. Four of them carry a non-empty
# default, so "was it given" cannot be read off the value, and the refusal
# (check_xray_flags) has to name the flag the operator typed.
XR_FLAGS_GIVEN=""

# Resolve a payload value: if it starts with "@", treat the rest as a path
# and read the file content. Otherwise return as-is. Mirrors curl's `-d @file`
# convention. Matters for long payloads: Linux TTY canonical-mode buffer
# truncates pastes at 4096 bytes, so anything pasted directly into the
# terminal (or via `--payload "..."` with the user shell-pasting into the
# command line) gets cut. File-backed payload sidesteps the TTY entirely.
# Wipe everything install-iceslab-node.sh creates: systemd unit, binary, source
# checkout, env dir, UFW allow-rule for the mTLS port, and the per-protocol
# config the script generates (hysteria/xray service config).
# The core binaries are not this function's: --uninstall takes them off first
# (uninstall_all below, E41), and --reset and --keep-cores leave them, so only
# the config files tied to the panel's domain/email/keys are wiped here.
# Idempotent, safe on a half-installed VPS.
#
# do_uninstall [keep_protocol_rules]: with 1 the ufw rules of the protocols stay
# (--uninstall --keep-cores: the cores stay, and the operator may run them
# themselves); --reset and a full --uninstall take them off. The ports the agent
# opened for its inbounds and the buffer/BBR drop-in follow the same switch.
do_uninstall() {
  local keep_protocol_rules="${1:-0}" rule agent_rules="" agent_rules_found=0
  # What the agent opened in ufw for its inbounds' ports (firewall.Allow), one
  # port/proto per line in the file it keeps beside the stored push. Read before
  # the env directory goes. An agent from before the record has none.
  if [[ -r /etc/iceslab-node/firewall-rules ]]; then
    agent_rules_found=1
    agent_rules=$(grep -E '^[0-9]{1,5}/(tcp|udp)$' /etc/iceslab-node/firewall-rules || true)
  fi
  log "Stopping iceslab-node service (if running)"
  systemctl stop iceslab-node 2>/dev/null || true
  systemctl disable iceslab-node 2>/dev/null || true
  # The chain outlives the agent (its own scope): a wipe must take it down, or
  # it keeps its ports on a config nobody owns any more.
  stop_chain

  log "Removing systemd unit + drop-ins"
  rm -f /etc/systemd/system/iceslab-node.service
  rm -rf /etc/systemd/system/iceslab-node.service.d

  log "Stopping + removing protocol-specific services + their generated configs"
  for svc in hysteria xray; do
    systemctl stop "$svc" 2>/dev/null || true
    systemctl disable "$svc" 2>/dev/null || true
  done
  rm -f /etc/systemd/system/hysteria.service
  rm -rf /etc/systemd/system/hysteria.service.d
  rm -f /etc/hysteria/config.yaml
  rm -f /etc/xray/config.json

  # Port-hopping cleanup. Stopping the systemd unit fires its ExecStop=
  # which calls `iceslab-hyhop down` to remove the iptables rule. After
  # that we can remove the script + unit.
  systemctl stop iceslab-hyhop 2>/dev/null || true
  systemctl disable iceslab-hyhop 2>/dev/null || true
  rm -f /etc/systemd/system/iceslab-hyhop.service
  rm -f /usr/local/bin/iceslab-hyhop
  systemctl daemon-reload || true

  log "Removing binary"
  rm -f /usr/local/bin/iceslab-node /usr/local/bin/iceslab-node.prev /usr/local/bin/iceslab-node.new
  rm -f /usr/local/bin/iceslab-node.prev.tmp /usr/local/bin/iceslab-node.rb "${CHAIN_LOGROTATE:-/etc/logrotate.d/iceslab-node-chain}"
  if [[ -e "${LOGROTATE_DROPIN:-/etc/systemd/system/logrotate.service.d/iceslab-node.conf}" ]]; then
    rm -f "${LOGROTATE_DROPIN:-/etc/systemd/system/logrotate.service.d/iceslab-node.conf}"
    rmdir /etc/systemd/system/logrotate.service.d 2>/dev/null || true
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi

  log "Removing env directory (/etc/iceslab-node)"
  rm -rf /etc/iceslab-node

  # 99-iceslab.conf (buffers, fq, BBR) is this script's own file. The values
  # stay in the running kernel until the next boot; nothing here puts back the
  # ones from before, the install never wrote them down.
  if [[ "$keep_protocol_rules" != 1 && -e /etc/sysctl.d/99-iceslab.conf ]]; then
    log "Removing /etc/sysctl.d/99-iceslab.conf"
    rm -f /etc/sysctl.d/99-iceslab.conf
  fi

  # fail2ban: remove only our jail/filter and leave the package installed, it
  # may protect other services. Not /etc/fail2ban/jail.local: no version of this
  # script ever wrote it (the jail is jail.d/iceslab.local), and it is fail2ban's
  # own place for local configuration, where an operator's jails live.
  rm -f /etc/fail2ban/jail.d/iceslab.local \
        /etc/fail2ban/filter.d/iceslab-hysteria.conf
  systemctl reload fail2ban 2>/dev/null || true

  log "Removing source checkout ($ICESLAB_NODE_DIR)"
  rm -rf "$ICESLAB_NODE_DIR"

  # The rules into a variable first, never `| grep -q` (E33): under pipefail
  # grep leaving early can kill ufw with SIGPIPE and the rule is left behind.
  if command -v ufw >/dev/null; then
    ufw_rules=$(ufw status 2>/dev/null || true)
    if grep -q "${NODE_PORT}/tcp" <<<"$ufw_rules"; then
      log "Removing UFW allow rule for ${NODE_PORT}/tcp"
      ufw --force delete allow "${NODE_PORT}/tcp" >/dev/null || true
    fi
    # --panel-ip made the agent's rule one per panel IP, `allow from <ip> to any
    # port N proto tcp`, which the delete above does not take. The IPs are read
    # off `ufw status`, not an env file (the install never kept them): every
    # ALLOW row for the agent's port with a source. Only this port, so rules on
    # other ports keep their sources; an operator's own source rule on the agent
    # port goes too, the agent it was for is gone. The v6 twin of a world-open
    # rule reads "Anywhere (v6)" and is gone with the delete above.
    local line to action from rest
    while read -r line; do
      line=${line//(v6)/}
      line=${line//ALLOW IN/ALLOW}
      read -r to action from rest <<<"$line"
      [[ "$to" == "${NODE_PORT}/tcp" && "$action" == ALLOW ]] || continue
      [[ -n "$from" && "$from" != Anywhere ]] || continue
      log "Removing UFW allow rule for ${NODE_PORT}/tcp from ${from}"
      ufw --force delete allow from "$from" to any port "$NODE_PORT" proto tcp >/dev/null || true
    done <<<"$ufw_rules"
    # The open rules the firewall step wrote for the protocols (PROTOCOL_PORTS):
    # `delete allow <port>/<proto>` takes only that rule, never one that names a
    # source address, so an operator's own rule for these ports stays.
    if [[ "$keep_protocol_rules" != 1 ]]; then
      # The ports the agent opened for its inbounds, by its own record. Never
      # SSH, whatever the file says; `delete allow N/proto` takes only the open
      # rule, one that names a source stays.
      if [[ $agent_rules_found -eq 0 ]]; then
        log "No record of the ports the agent opened (an older agent): its ufw rules for inbound ports stay"
      fi
      for rule in $agent_rules; do
        [[ "${rule%%/*}" != 22 ]] || continue
        log "Removing UFW allow rule for ${rule} (opened by the agent)"
        ufw --force delete allow "$rule" >/dev/null || true
      done
      for rule in $PROTOCOL_PORTS; do
        if grep -Eq "^${rule}( \(v6\))?[[:space:]]+ALLOW( IN)?[[:space:]]+Anywhere" <<<"$ufw_rules"; then
          log "Removing UFW allow rule for ${rule}"
          ufw --force delete allow "$rule" >/dev/null || true
        fi
      done
    fi
  fi
}

# ───── --uninstall: the cores too ─────
#
# E41, 25.09 on ru-01: --uninstall stopped at the agent (do_uninstall above
# keeps upstream binaries by design). xray, sing-box, hysteria and the AWG
# module stayed on the machine, the next install without --engines found them,
# the node came up "without cores" while everything stood there, and a host
# bound to it by the fact. To an operator --uninstall means a clean machine.
#
# So --uninstall is now, in this order:
#   1. stop the agent, so nothing starts a core again;
#   2. stop every core our bootstraps put on a machine (stop_cores);
#   3. run each bootstrap-*.sh --remove from the checkout while it is still
#      there (remove_cores); a --remove refuses a running core, hence 2 first;
#   4. do_uninstall, which removes the checkout last.
# --keep-cores keeps the old behaviour (1 and 4 only), for an operator who
# keeps the cores themselves.

# The open ufw rules the firewall step writes for the cores (443/tcp for xray,
# naive, mtproto, mieru; 443/udp for hysteria, amneziawg, wireguard, mieru; 80/tcp
# for the ACME of hysteria and naive; 1234/udp for amneziawg, wireguard), taken
# off by do_uninstall.
PROTOCOL_PORTS="443/tcp 443/udp 80/tcp 1234/udp"
UFW_DEFAULT_FILE=/etc/default/ufw
PROC_ROOT=/proc
# Where the fail2ban block writes; a variable only so a test can run it in a
# temporary directory (the uninstall names /etc/fail2ban itself).
FAIL2BAN_DIR=/etc/fail2ban

# find_ssh_connection: SSH_CONNECTION of the ssh session this run belongs to,
# for when the environment lost it (`sudo bash ...` resets it, which is the usual
# way to run this). Walks up the process tree from this shell (PPid in
# /proc/<pid>/status) and prints the first ancestor's SSH_CONNECTION (NUL-separated
# in /proc/<pid>/environ, readable as root); nothing when no ancestor has one.
find_ssh_connection() {
  local pid=$$ val n=0
  while [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 && $n -lt 64 ]]; do
    n=$((n + 1))
    val="$(tr '\0' '\n' <"$PROC_ROOT/$pid/environ" 2>/dev/null | sed -n 's/^SSH_CONNECTION=//p' | head -n 1 || true)"
    if [[ -n "$val" ]]; then
      printf '%s' "$val"
      return 0
    fi
    pid="$(sed -n 's/^PPid:[[:space:]]*//p' "$PROC_ROOT/$pid/status" 2>/dev/null || true)"
  done
  return 0
}

# stop_chain: the cascade chain's sing-box, which no longer dies with the agent
# (23.6). Its transient scope(s) first, then whatever still runs the agent's
# chain config, by its command line (a chain a pre-23.6 agent started has no scope).
CHAIN_CONFIG_PATH=/etc/iceslab-node/chain/config.json
stop_chain_scopes() {
  local u
  for u in $(systemctl list-units --plain --no-legend --all 'iceslab-chain-*.scope' 2>/dev/null | awk '{print $1}' || true); do
    systemctl stop "$u" >/dev/null 2>&1 || true
  done
}
stop_chain() {
  stop_chain_scopes
  pkill -TERM -f -- "run -c $CHAIN_CONFIG_PATH" >/dev/null 2>&1 || true
  for _ in 1 2 3 4 5; do
    pgrep -f -- "run -c $CHAIN_CONFIG_PATH" >/dev/null 2>&1 || return 0
    sleep 1
  done
  pkill -KILL -f -- "run -c $CHAIN_CONFIG_PATH" >/dev/null 2>&1 || true
}

AGENT_BIN=/usr/local/bin/iceslab-node
NODE_ENV_FILE=/etc/iceslab-node/env

# node_env_value KEY: the value the agent's env file gives KEY, "" when absent.
node_env_value() {
  sed -n "s/^$1=//p" "$NODE_ENV_FILE" 2>/dev/null | tail -n1 || true
}

# agent_answers: the agent's own port, read from its env file, answers. The API
# is mTLS with a pinned panel client certificate, which the installer does not
# hold: a bare request is refused AFTER the TLS handshake (curl 35/56/58/60/83),
# and that refusal is what a live agent gives. A dead port (7), a timeout (28) or
# no listener is not an answer.
agent_answers() {
  local host port rc=0
  port=$(node_env_value NODE_PORT)
  host=$(node_env_value NODE_HOST)
  case "$host" in
    ""|0.0.0.0|::|"[::]") host=127.0.0.1 ;;
    *:*) [[ "$host" == \[* ]] || host="[$host]" ;;
  esac
  curl -ksS --max-time 3 -o /dev/null "https://${host}:${port:-1337}/healthz" >/dev/null 2>&1 || rc=$?
  case $rc in 0|35|56|58|60|83) return 0 ;; esac
  return 1
}

agent_nrestarts() { systemctl show -p NRestarts --value iceslab-node 2>/dev/null || true; }

# The agent's restore marker (26.1): written atomically after the agent has
# restored its cores and the chain, one JSON object, e.g.
#   {"agentStartedAt":"...","finishedAt":"...","version":"...",
#    "cores":[{"name":"xray","ok":true},{"name":"x","ok":false,"error":"..."}],
#    "chain":{"ok":true,"adopted":true}}
# The installer carries no JSON tool (no jq, no python3 on a bare node), so the
# cores are read with sed/grep; this function is the only place that knows the
# shape. The error texts are cut out first: they hold braces and quotes.
RESTORE_MARKER=${RESTORE_MARKER:-/run/iceslab-node/restore.json}
# restore_marker_cores <file> <true|false|chain>: the names of the cores the
# marker lists with that ok; "chain": the chain object's ok (true or false).
# Escaped backslashes (\\) go before escaped quotes (\"): an error that ends in
# a backslash is `\\"` in the file, and must not eat the quote that closes it.
restore_marker_cores() {
  local objs
  objs=$(tr -d '\n' <"$1" 2>/dev/null |
    sed 's/\\\\//g; s/\\"//g; s/"error"[[:space:]]*:[[:space:]]*"[^"]*"//g' |
    grep -o '{[^{}]*}' || true)
  if [[ "$2" == chain ]]; then
    grep -v '"name"' <<<"$objs" |
      sed -n 's/.*"ok"[[:space:]]*:[[:space:]]*\(true\|false\).*/\1/p' | head -n1 || true
    return 0
  fi
  grep -E "\"ok\"[[:space:]]*:[[:space:]]*$2" <<<"$objs" |
    sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' || true
}

# running_core_engines: the marker's engines (the part after "@" in
# "<protocol>@<engine>") of the core processes alive now, one per line. Process
# -> engine, as the agent names them: xray -> xray (shadowsocks runs on it too),
# sing-box -> singbox, hysteria -> hysteria, mtg -> mtproto, caddy-naive -> naive,
# mita -> mieru, the python mtprotoproxy.py -> mtprotoproxy. The cascade chain is
# a sing-box too ("run -c <chain config>"): its pids are not a core. AmneziaWG
# and WireGuard are kernel interfaces, not processes, and are not looked at: an
# interface may as well be a cascade leg the marker never lists as a core.
#
# Only the processes in the agent's own cgroup count (in_agent_cgroup): the
# restore of the new agent brings back the cores IT runs, and a core of an old
# systemd unit or one started by hand outside the agent is not its to restore.
# Such a core is not mandatory: a marker that lists it down is a warning only.
PROC_ROOT=${PROC_ROOT:-/proc}
AGENT_CGROUP=/system.slice/iceslab-node.service
in_agent_cgroup() { grep -qF -- "$AGENT_CGROUP" "$PROC_ROOT/$1/cgroup" 2>/dev/null; }
running_core_engines() {
  local p e pid chain_pids up
  chain_pids=$(pgrep -f -- "run -c $CHAIN_CONFIG_PATH" 2>/dev/null || true)
  for p in $CORE_PROCESSES; do
    case "$p" in
      xray) e=xray ;; sing-box) e=singbox ;; hysteria) e=hysteria ;;
      mtg) e=mtproto ;; caddy-naive) e=naive ;; mita) e=mieru ;;
      *) continue ;;
    esac
    up=0
    for pid in $(pgrep -x "$p" 2>/dev/null || true); do
      grep -qxF -- "$pid" <<<"$chain_pids" && continue
      if in_agent_cgroup "$pid"; then up=1; fi
    done
    [[ $up -eq 0 ]] || echo "$e"
  done
  for pid in $(pgrep -f -- "$MTPROTOPROXY_SCRIPT_PATH" 2>/dev/null || true); do
    if in_agent_cgroup "$pid"; then echo mtprotoproxy; break; fi
  done
}

# restore_marker_verdict <file> <ok-before> <known>: 0 when nothing that has to
# be up is down; else prints the names. ok-before is the cores the previous
# agent's marker listed as up (a core that was already down before the upgrade
# is not the upgrade's fault). known=1: the previous agent left a marker, so
# ok-before is the whole truth. known=0 (the first upgrade from an agent older
# than 26.1, which writes none): the engines whose processes were alive before
# the restart (VERIFY_PREV_ENGINES, running_core_engines: one engine per line)
# stand for it: such an engine without one ok:true core in the marker fails. A
# down core of an engine that was running but has another ok:true core is a
# warning of its own (the engine is up, the core is not: check it), and so is a
# core of an engine that was not running, which does not fail it either (a core
# that has been refusing its config for months would roll every such upgrade
# back). The chain: alive before the restart (VERIFY_CHAIN_BEFORE=1) and
# "chain":{"ok":false} fails, with or without the previous marker.
restore_marker_verdict() {
  local n bad="" down up warm=""
  down=$(restore_marker_cores "$1" false)
  if [[ "${3:-0}" != 1 ]]; then
    up=$(restore_marker_cores "$1" true | sed 's/.*@//')
    while IFS= read -r n; do
      [[ -n "$n" ]] || continue
      grep -qxF -- "$n" <<<"$up" || bad+="${bad:+, }$n"
    done <<<"${VERIFY_PREV_ENGINES:-}"
    for n in $down; do
      if ! grep -qxF -- "${n##*@}" <<<"${VERIFY_PREV_ENGINES:-}"; then
        warm+="$n "
      elif grep -qxF -- "${n##*@}" <<<"$up"; then
        warn "the new agent: ${n} did not start (its engine was running before the restart and another core of it is up: not rolled back; check it)" >&2
      fi
    done
    [[ -z "$warm" ]] || warn "the new agent did not start: ${warm}(not running before the restart, and the agent before it left no restore marker to compare with: not rolled back; check them)" >&2
  else
    for n in $down; do
      if grep -qxF -- "$n" <<<"$2"; then bad+="${bad:+, }$n"; fi
    done
  fi
  if [[ "${VERIFY_CHAIN_BEFORE:-0}" == 1 && "$(restore_marker_cores "$1" chain)" == false ]]; then
    bad+="${bad:+, }the cascade chain"
  fi
  [[ -z "$bad" ]] || { printf '%s' "$bad"; return 1; }
}

# verify_agent_upgrade: the restarted agent is trusted only after, in this order:
#  1. READY, within UPGRADE_VERIFY_SEC (120): the agent's restore marker
#     (RESTORE_MARKER, newer than VERIFY_STAMP, the file touched before the
#     restart) when the new binary writes one; otherwise (a ref older than 26.1)
#     its port answering. A marker that lists a core which was up before the
#     upgrade as down (restore_marker_verdict) fails here. With a marker and a
#     chain alive before the restart (VERIFY_CHAIN_BEFORE=1) the chain's process
#     has to exist at that moment; its pid is remembered there, NOT taken before
#     the restart: on the first upgrade from an agent older than 23.6 the chain
#     lives in the agent's cgroup and restarts once with it, by design.
#  2. UPGRADE_WATCH_SEC (30) seconds in which the unit stays active, NRestarts
#     does not move (an agent that starts, answers once and dies a few seconds
#     later is restarted by systemd: Restart=always) and the port answers, from
#     its first answer to the last second. One missed answer is not a failure
#     (a loaded node, curl's 3 s): UPGRADE_QUIET_MAX (3) in a row is. With the
#     chain's pid remembered, it has to be there in every second, the same pid:
#     a chain that is gone or was restarted fails the watch (and rolls back).
# The restore of the cores comes before the agent's port opens, so a node with
# many cores answers late: that is what the long first window is for. Sets
# UPGRADE_VERIFY_WHY on failure. VERIFY_PREV_OK: see restore_marker_verdict.
verify_agent_upgrade() {
  local window="${UPGRADE_VERIFY_SEC:-120}" watch="${UPGRADE_WATCH_SEC:-30}"
  local n0 n i answered=0 quiet=0 ready=0 markered=0 bad chain_ref="" chain_now
  UPGRADE_VERIFY_WHY=""
  grep -aq 'restore\.json' "$AGENT_BIN" 2>/dev/null && markered=1
  n0=$(agent_nrestarts)
  for ((i = 1; i <= window && ready == 0; i++)); do
    sleep 1
    if ! systemctl is-active --quiet iceslab-node 2>/dev/null || systemctl is-failed --quiet iceslab-node 2>/dev/null; then
      UPGRADE_VERIFY_WHY="the unit is not active ${i}s after the restart"
      return 1
    fi
    n=$(agent_nrestarts)
    if [[ "$n" != "$n0" ]]; then
      UPGRADE_VERIFY_WHY="the agent was restarted by systemd (NRestarts ${n0:-?} -> ${n:-?}) ${i}s after the restart"
      return 1
    fi
    if [[ $markered -eq 1 ]]; then
      if [[ -s "$RESTORE_MARKER" && "$RESTORE_MARKER" -nt "${VERIFY_STAMP:-/nonexistent}" ]]; then
        if ! bad=$(restore_marker_verdict "$RESTORE_MARKER" "${VERIFY_PREV_OK:-}" "${VERIFY_PREV_KNOWN:-0}"); then
          UPGRADE_VERIFY_WHY="the agent's restore marker lists as not started what was up before the upgrade: ${bad}"
          return 1
        fi
        if [[ "${VERIFY_CHAIN_BEFORE:-0}" == 1 ]]; then
          chain_ref=$(pgrep -f -- "run -c $CHAIN_CONFIG_PATH" 2>/dev/null | head -n1 || true)
          if [[ -z "$chain_ref" ]]; then
            UPGRADE_VERIFY_WHY="the cascade chain is gone (it was running before the restart, none when the restore marker landed) ${i}s after the restart"
            return 1
          fi
        fi
        ready=1
      fi
    elif agent_answers; then
      ready=1
    fi
  done
  if [[ $ready -eq 0 ]]; then
    if [[ $markered -eq 1 ]]; then
      UPGRADE_VERIFY_WHY="the agent wrote no restore marker (${RESTORE_MARKER}) in ${window}s"
    else
      UPGRADE_VERIFY_WHY="the agent never answered on its port in ${window}s"
    fi
    return 1
  fi
  for ((i = 1; i <= watch; i++)); do
    sleep 1
    if ! systemctl is-active --quiet iceslab-node 2>/dev/null || systemctl is-failed --quiet iceslab-node 2>/dev/null; then
      UPGRADE_VERIFY_WHY="the unit is not active ${i}s into the watch after the restore"
      return 1
    fi
    n=$(agent_nrestarts)
    if [[ "$n" != "$n0" ]]; then
      UPGRADE_VERIFY_WHY="the agent was restarted by systemd (NRestarts ${n0:-?} -> ${n:-?}) ${i}s into the watch after the restore"
      return 1
    fi
    if [[ -n "$chain_ref" ]]; then
      chain_now=$(pgrep -f -- "run -c $CHAIN_CONFIG_PATH" 2>/dev/null || true)
      if [[ -z "$chain_now" ]]; then
        UPGRADE_VERIFY_WHY="the cascade chain is gone (pid ${chain_ref} -> none) ${i}s into the watch after the restore"
        return 1
      elif ! grep -qxF -- "$chain_ref" <<<"$chain_now"; then
        UPGRADE_VERIFY_WHY="the cascade chain was restarted (pid ${chain_ref} -> $(head -n1 <<<"$chain_now")) ${i}s into the watch after the restore"
        return 1
      fi
    fi
    if agent_answers; then
      answered=1; quiet=0
    elif [[ $answered -eq 1 ]] && (( ++quiet >= ${UPGRADE_QUIET_MAX:-3} )); then
      UPGRADE_VERIFY_WHY="the agent stopped answering on its port (${quiet} checks in a row) ${i}s into the watch after the restore"
      return 1
    fi
  done
  if [[ $answered -ne 1 ]]; then
    UPGRADE_VERIFY_WHY="the agent never answered on its port in the ${watch}s after the restore"
    return 1
  fi
  return 0
}

# rollback_agent_upgrade: the previous binary back (a copy: .prev stays for the
# next manual rollback) and the agent restarted. 1 when there is none to put back.
# An agent from before 23.6 does not know the chain's scope: it would start a
# second chain on the ports the new agent's scope still holds. Told apart by the
# scope's description ("outlives iceslab-node", in every agent since 23.6), not
# by "iceslab-chain-": 51fc3d9c and older carry that too, as the prefix of the
# temporary directory their config check makes (stand 26.4). The scope goes first,
# and chain.pid with it (it describes a process of the agent being rolled back).
# chain.refused: an agent without the string "chain.refused" (older than 25.1)
# does not read it, and the block it accepted and saved would be refused again by
# the next --upgrade: the file is renamed to chain.refused.rolledback (overwriting
# an earlier one), out of the way and still there to read. An agent that knows
# the file keeps it in place. An agent that knows the scope adopts
# the running chain. An agent that writes no restore marker (no "restore.json" in
# it) would leave the new agent's marker behind as if it were its own: removed.
rollback_agent_upgrade() {
  [[ -f "$AGENT_BIN.prev" ]] || return 1
  systemctl stop iceslab-node >/dev/null 2>&1 || true
  if ! grep -aq 'outlives iceslab-node' "$AGENT_BIN.prev" 2>/dev/null; then
    stop_chain_scopes
    rm -f "$(dirname "$CHAIN_CONFIG_PATH")/chain.pid"
  fi
  grep -aq 'restore\.json' "$AGENT_BIN.prev" 2>/dev/null || rm -f "$RESTORE_MARKER"
  if ! grep -aq 'chain\.refused' "$AGENT_BIN.prev" 2>/dev/null; then
    local refused; refused="$(dirname "$CHAIN_CONFIG_PATH")/chain.refused"
    [[ ! -e "$refused" ]] || mv -f "$refused" "$refused.rolledback" 2>/dev/null || true
  fi
  cp -p "$AGENT_BIN.prev" "$AGENT_BIN.rb" && mv -f "$AGENT_BIN.rb" "$AGENT_BIN" || return 1
  systemctl restart iceslab-node.service >/dev/null 2>&1 || true
  sleep "${UPGRADE_ROLLBACK_WAIT_SEC:-3}"
  systemctl is-active --quiet iceslab-node 2>/dev/null
}

# install_chain_logrotate: the cascade chain's sing-box writes
# /etc/iceslab-node/chain/chain.log; the agent trims it only while it runs, and a
# stopped or crashing agent left it growing without bound (~1.2 GB a day in a
# failure). copytruncate: sing-box keeps its descriptor. Written on an upgrade
# too: an existing node gets it without a reinstall. chain.log is 0600 and holds
# the domains of the connections the chain carried: keep it out of backups of
# /etc/iceslab-node.
#
# Debian's logrotate.service runs with ProtectSystem=full: /etc is read-only to
# it, the rotation of chain.log fails with EROFS and the unit sits in failed
# every day. The drop-in opens just the chain directory (with "-": a node that
# never ran a chain has no such directory, and a missing ReadWritePaths= entry
# would fail the whole unit).
CHAIN_LOGROTATE=/etc/logrotate.d/iceslab-node-chain
LOGROTATE_DROPIN=/etc/systemd/system/logrotate.service.d/iceslab-node.conf
install_chain_logrotate() {
  [[ -d "$(dirname "$CHAIN_LOGROTATE")" ]] || return 0
  install_logrotate_dropin
  cat >"$CHAIN_LOGROTATE" <<'EOF'
/etc/iceslab-node/chain/chain.log {
    daily
    maxsize 50M
    rotate 2
    copytruncate
    missingok
    notifempty
    compress
    delaycompress
}
EOF
}

install_logrotate_dropin() {
  local want
  want=$'[Service]\nReadWritePaths=-/etc/iceslab-node/chain\n'
  [[ "$(cat "$LOGROTATE_DROPIN" 2>/dev/null || true)" == "${want%$'\n'}" ]] && return 0
  mkdir -p "$(dirname "$LOGROTATE_DROPIN")" || return 0
  printf '%s' "$want" >"$LOGROTATE_DROPIN" || return 0
  systemctl daemon-reload >/dev/null 2>&1 || true
}

# upgrade_tail (--upgrade): the agent binary is already replaced. Optionally the
# cores named by --engines, then restart the agent and only the agent.
upgrade_tail() {
  local chain_before="" chain_pid="" ready=false i
  FAILED_ENGINES=()
  step "Upgrade in place (/etc/iceslab-node kept)"
  chain_pid=$(pgrep -f -- "run -c $CHAIN_CONFIG_PATH" 2>/dev/null | head -n1 || true)
  chain_before="$chain_pid"
  if [[ -n "$chain_pid" && ! -f /etc/iceslab-node/chain/chain.pid ]]; then
    warn "the running chain (pid $chain_pid) was started by an agent older than the one this installs: it is in the agent's own cgroup and restarts with it, ONCE. Upgrades after this one leave it running."
  fi
  if [[ ${#ENGINES[@]} -gt 0 ]]; then
    export HYSTERIA_PORT_RANGE="$HY_PORT_RANGE"
    install_engines "$ICESLAB_NODE_DIR/apps/node/scripts"
  fi
  # The marker of the run being replaced (if any): which cores were up, and the
  # stamp a marker has to be newer than to be the new run's.
  VERIFY_PREV_OK=""; VERIFY_PREV_KNOWN=0
  # What was alive before the restart: the engines' processes (the first upgrade
  # from an agent with no marker has nothing else to compare with) and the chain.
  VERIFY_PREV_ENGINES=$(running_core_engines)
  VERIFY_CHAIN_BEFORE=0; [[ -z "$chain_before" ]] || VERIFY_CHAIN_BEFORE=1
  if [[ -s "$RESTORE_MARKER" ]]; then VERIFY_PREV_OK=$(restore_marker_cores "$RESTORE_MARKER" true); VERIFY_PREV_KNOWN=1; fi
  VERIFY_STAMP=$(mktemp) || VERIFY_STAMP=""
  log "Restarting iceslab-node (the agent only; the clients of the node's own cores reconnect within 2-4 s)"
  systemctl restart iceslab-node.service
  log "Waiting for the agent's restore marker (up to ${UPGRADE_VERIFY_SEC:-120}s), then watching it for ${UPGRADE_WATCH_SEC:-30}s (active, no restarts, port answering)"
  if verify_agent_upgrade; then
    ready=true
    rm -f "$VERIFY_STAMP"
    ok "iceslab-node ${AGENT_VERSION} restored its cores, stayed active and answered for ${UPGRADE_WATCH_SEC:-30}s, no restarts"
  else
    rm -f "$VERIFY_STAMP"
    warn "iceslab-node ${AGENT_VERSION} failed the upgrade check: ${UPGRADE_VERIFY_WHY}"
    warn "Check: journalctl -u iceslab-node -e -o short-iso"
    if rollback_agent_upgrade; then
      fail "UPGRADE FAILED and rolled back: ${AGENT_BIN}.prev is the agent again and it is active. Reason: ${UPGRADE_VERIFY_WHY}"
    elif [[ -f "$AGENT_BIN.prev" ]]; then
      fail "UPGRADE FAILED, the previous binary was put back (${AGENT_BIN}.prev) but the agent is not active either. Reason: ${UPGRADE_VERIFY_WHY}. Check: journalctl -u iceslab-node -e"
    else
      fail "UPGRADE FAILED and there is no previous binary to put back (${AGENT_BIN}.prev). Reason: ${UPGRADE_VERIFY_WHY}"
    fi
  fi
  chain_pid=$(pgrep -f -- "run -c $CHAIN_CONFIG_PATH" 2>/dev/null | head -n1 || true)
  if [[ -n "$chain_before" ]]; then
    if [[ "$chain_pid" == "$chain_before" ]]; then
      ok "the cascade chain kept running (pid $chain_pid)"
    else
      warn "the cascade chain was restarted (pid ${chain_before} -> ${chain_pid:-none})"
    fi
  fi
  printf '\n  Upgraded    agent %s; kept /etc/iceslab-node, the unit, the firewall and the cores (the cores restarted with the agent: their clients reconnected within 2-4 s)\n' "$AGENT_VERSION"
  printf '  Previous    %s.prev (manual rollback: see UPGRADE IN PLACE in this script)\n' "$AGENT_BIN"
  printf '  Logs        journalctl -u iceslab-node -f -o short-iso\n\n'
  if [[ ${#FAILED_ENGINES[@]} -gt 0 ]]; then
    warn "not every core went on: ${FAILED_ENGINES[*]}"
    exit 1
  fi
  $ready
}

# The processes of the cores our bootstraps install, by name.
CORE_PROCESSES="xray sing-box hysteria mtg caddy-naive mita"
# mtprotoproxy runs as python3: not found by name, but by its script's path.
MTPROTOPROXY_SCRIPT_PATH=/opt/mtprotoproxy/mtprotoproxy.py

# stop_cores: every core down, whoever started it: the agent (its children),
# systemd (units of older installs, mita, awg-quick@), or by hand.
stop_cores() {
  local u i p left
  for u in hysteria hysteria-server mita xray caddy-naive mtg iceslab-hyhop; do
    systemctl stop "$u" >/dev/null 2>&1 || true
  done
  for u in $(systemctl list-units --plain --no-legend 'xray@*' 'awg-quick@*' 'wg-quick@*' 2>/dev/null | awk '{print $1}' || true); do
    systemctl stop "$u" >/dev/null 2>&1 || true
  done
  # Every AmneziaWG interface, the users' and a cascade leg's alike.
  for i in $(ip -o link show type amneziawg 2>/dev/null | awk -F': ' '{print $2}' || true); do
    i="${i%%@*}"
    awg-quick down "$i" >/dev/null 2>&1 || ip link del "$i" >/dev/null 2>&1 || true
  done
  # Every plain WireGuard interface (type wireguard; awg0 is not one).
  for i in $(ip -o link show type wireguard 2>/dev/null | awk -F': ' '{print $2}' || true); do
    i="${i%%@*}"
    wg-quick down "$i" >/dev/null 2>&1 || ip link del "$i" >/dev/null 2>&1 || true
  done
  for p in $CORE_PROCESSES; do
    pkill -TERM -x "$p" >/dev/null 2>&1 || true
  done
  pkill -TERM -f "$MTPROTOPROXY_SCRIPT_PATH" >/dev/null 2>&1 || true
  for _ in 1 2 3 4 5; do
    left=""
    for p in $CORE_PROCESSES; do
      if pgrep -x "$p" >/dev/null 2>&1; then left+="$p "; fi
    done
    if pgrep -f "$MTPROTOPROXY_SCRIPT_PATH" >/dev/null 2>&1; then left+="mtprotoproxy "; fi
    [[ -z "$left" ]] && return 0
    sleep 1
  done
  for p in $left; do
    if [[ "$p" == mtprotoproxy ]]; then
      pkill -KILL -f "$MTPROTOPROXY_SCRIPT_PATH" >/dev/null 2>&1 || true
    else
      pkill -KILL -x "$p" >/dev/null 2>&1 || true
    fi
  done
}

# core_present <engine>: something of this core is on the machine, the fact
# the summary is written from.
core_present() {
  case "$1" in
    xray)      [[ -e /usr/local/bin/xray ]] ;;
    singbox)   [[ -e /usr/local/bin/sing-box ]] ;;
    hysteria)  [[ -e /usr/local/bin/hysteria ]] ;;
    mtproto)   [[ -e /usr/local/bin/mtg ]] ;;
    mtprotoproxy) [[ -e /opt/mtprotoproxy/mtprotoproxy.py ]] ;;
    naive)     [[ -e /usr/local/bin/caddy-naive ]] ;;
    mieru)     [[ -e /usr/local/bin/mita ]] || dpkg -s mita >/dev/null 2>&1 ;;
    amneziawg) command -v awg >/dev/null 2>&1 || [[ -n "$(dkms status amneziawg 2>/dev/null || true)" ]] ;;
    # wg is on every AWG node too; the env block is what says the node was set
    # up for plain WireGuard (bootstrap-wireguard.sh writes it).
    wireguard) grep -q '^# >>> iceslab-node env:wireguard >>>' "${ICESLAB_NODE_ENV:-/etc/iceslab-node/env}" 2>/dev/null ;;
    *) return 1 ;;
  esac
}

# remove_cores <scripts dir>: each bootstrap's --remove, the present cores and
# the absent ones alike (a --remove of nothing is quiet, and it sweeps what an
# older install left). Sets REMOVED_CORES and KEPT_CORES for the summary, from
# what was present before.
remove_cores() {
  local dir="$1" e script present
  REMOVED_CORES=()
  KEPT_CORES=()
  for e in $KNOWN_ENGINES; do
    present=0
    core_present "$e" && present=1
    script="$dir/$(bootstrap_of "$e")"
    if [[ ! -f "$script" ]]; then
      [[ $present -eq 1 ]] && KEPT_CORES+=("$e (no $script)")
      continue
    fi
    # A bootstrap from before --remove takes the flag for an install: it would
    # put the core BACK on the machine. Asked of the file, not a pipe.
    if ! grep -q 'NODE_ENV_REMOVE' "$script"; then
      [[ $present -eq 1 ]] && KEPT_CORES+=("$e (the checkout predates --remove)")
      continue
    fi
    # ICESLAB_UNINSTALL: every core goes, so a bootstrap's warning about what
    # its removal leaves another core without is noise here.
    if ICESLAB_UNINSTALL=1 bash "$script" --remove; then
      [[ $present -eq 1 ]] && REMOVED_CORES+=("$e")
    elif [[ $present -eq 1 ]]; then
      KEPT_CORES+=("$e (its --remove refused, see above)")
    fi
  done
  # Not the status of the last `[[ present ]] &&` above: under set -e a core
  # that was simply absent would end the uninstall here.
  return 0
}

# uninstall_all: --uninstall, in the order the block above explains.
uninstall_all() {
  local removed kept
  log "Stopping iceslab-node service (if running)"
  systemctl stop iceslab-node 2>/dev/null || true
  REMOVED_CORES=()
  KEPT_CORES=()
  if [[ $KEEP_CORES -eq 1 ]]; then
    log "--keep-cores: the cores stay on this machine"
  else
    log "Stopping every core"
    stop_cores
    log "Removing the cores (bootstrap-*.sh --remove)"
    remove_cores "$ICESLAB_NODE_DIR/apps/node/scripts"
  fi
  do_uninstall "$KEEP_CORES"
  local e
  removed="agent"
  for e in "${REMOVED_CORES[@]}"; do removed+=", $e"; done
  kept=""
  for e in "${KEPT_CORES[@]}"; do kept+="${kept:+, }$e"; done
  [[ $KEEP_CORES -eq 1 ]] && kept="every core (--keep-cores)"
  log "Removed: ${removed}; kept: ${kept:-none}"
  # An AmneziaWG install sets ufw's forward policy to ACCEPT; the uninstall does
  # not put it back (it cannot know what it was before).
  if grep -q '^DEFAULT_FORWARD_POLICY="ACCEPT"' "$UFW_DEFAULT_FILE" 2>/dev/null; then
    log "Not restored: ufw's forward policy. An AmneziaWG install set DEFAULT_FORWARD_POLICY=\"ACCEPT\" in $UFW_DEFAULT_FILE (and ran 'ufw default allow routed'); set it back to DROP yourself if nothing else on this machine needs forwarding."
  fi
}

# confirm_reinstall: the decision about a previous install (EXISTING_INSTALL),
# taken before the bootstrap token is redeemed; it only asks and refuses, the
# wipe is do_uninstall's, later. --reset says yes in advance. TTY_DEV is the
# terminal the answer is read from.
TTY_DEV=/dev/tty
confirm_reinstall() {
  local ans
  [[ $EXISTING_INSTALL -eq 1 ]] || return 0
  # --upgrade is the existing install's own update: nothing is wiped, nothing asked.
  [[ $UPGRADE -eq 0 ]] || return 0
  if [[ $RESET -eq 1 ]]; then
    log "--reset given: wiping previous installation"
    return 0
  fi
  [[ -e "$TTY_DEV" ]] || fail "Previous install detected and no /dev/tty for prompt. Pass --reset to overwrite or --uninstall to remove."
  warn "Detected previous iceslab-node install on this VPS."
  warn "Re-installing against a different panel without wiping state will"
  warn "cause mTLS verification to fail (old server cert vs new panel CA)."
  # `read -rp "..." ans </dev/tty` silently lost the keypress in the
  # `bash <(curl ...)` process-substitution flow: the prompt printed but
  # the read returned empty, hitting the `*` branch with "Aborted by user"
  # even when `y` was typed. Splitting the prompt print from the read fixes
  # it, so read has /dev/tty as a clean terminal handle without the
  # prompt-print racing the input side.
  printf '\033[1;33mWipe previous installation and continue? [y/N]:\033[0m '
  # The device node is there over a non-interactive ssh too, and opening it
  # fails: a read that fails is not a person typing "n", and "Aborted by user"
  # about a session where nobody was asked sends the reader looking for the user.
  if ! read -r ans 2>/dev/null <"$TTY_DEV"; then
    printf '\n'
    fail "Could not read the answer from $TTY_DEV (not an interactive session). Pass --reset to overwrite or --uninstall to remove."
  fi
  case "${ans,,}" in
    y|yes) ;;
    *)     fail "Aborted by user. Pass --reset to skip this prompt, or --uninstall to remove without re-installing." ;;
  esac
}

resolve_payload() {
  local value="$1"
  if [[ "$value" == @* ]]; then
    local path="${value#@}"
    [[ -r "$path" ]] || fail "Cannot read payload file: $path"
    # Strip any whitespace/newlines a careless save might leave in the file.
    tr -d '\n\r \t' < "$path"
  else
    printf '%s' "$value"
  fi
}

# A bootstrap token passed as `--bootstrap <tok>` ends up in
# /proc/<pid>/cmdline for the lifetime of the install: any unprivileged
# local process can grab it and (within the 15-min TTL) issue a full mTLS
# keypair against the panel for this node. Reading from a file avoids the
# argv exposure; same shape as resolve_payload's @file convention.
resolve_bootstrap() {
  local value="$1"
  [[ -r "$value" ]] || fail "Cannot read bootstrap-file: $value"
  tr -d '\n\r \t' < "$value"
}

# ───── Cores: which, and how each goes on ─────

KNOWN_ENGINES="xray singbox hysteria amneziawg mtproto mtprotoproxy wireguard mieru naive"

# native_engine_of <protocol>: the core a --protocol runs on. The protocol is
# a label of the install, not a core: shadowsocks runs inside xray, and tuic,
# anytls and shadowtls run on sing-box.
native_engine_of() {
  case "$1" in
    xray|shadowsocks)                       echo xray ;;
    tuic|anytls|shadowtls)                  echo singbox ;;
    hysteria|amneziawg|naive|mtproto|mieru|wireguard) echo "$1" ;;
    *) return 1 ;;
  esac
}

# bootstrap_of <engine>: its script under apps/node/scripts. The same table as
# ENGINE_BOOTSTRAP in packages/shared/src/core-versions.ts, which the panel's
# "how to install" reads; bootstrap_env_test.go holds the two together.
bootstrap_of() {
  case "$1" in
    xray)      echo bootstrap-xray.sh ;;
    singbox)   echo bootstrap-singbox.sh ;;
    hysteria)  echo bootstrap-hysteria.sh ;;
    amneziawg) echo bootstrap-amneziawg.sh ;;
    mtproto)   echo bootstrap-mtg.sh ;;
    mtprotoproxy) echo bootstrap-mtprotoproxy.sh ;;
    wireguard) echo bootstrap-wireguard.sh ;;
    mieru)     echo bootstrap-mieru.sh ;;
    naive)     echo bootstrap-naive.sh ;;
    *) return 1 ;;
  esac
}

# resolve_engines: ENGINES, the set of cores this node gets; none of them is
# the main one. --engines names them; --protocol, the older spelling, adds the
# core it runs on; --with-singbox adds singbox. The set may be empty: nothing
# named installs the agent alone, and the cores come later from the node page.
# `--engines ''` is refused all the same: it names a list and puts nothing in.
#
# The order means nothing to the node. It matters only to an old checkout,
# which installs the first core alone (install_engines), so the core of
# --protocol goes first: that is the one such a command always installed.
resolve_engines() {
  local native e seen=" " listed=" "
  ENGINES=()
  if [[ -n "$PROTOCOL" ]]; then
    native="$(native_engine_of "$PROTOCOL")" || fail "Unknown protocol: $PROTOCOL"
    ENGINES=("$native")
    seen+="$native "
  fi
  if [[ "$ENGINES_GIVEN" == 1 || -n "$ENGINES_ARG" ]]; then
    local -a named=()
    IFS=',' read -ra named <<<"${ENGINES_ARG// /}"
    for e in "${named[@]}"; do
      [[ -n "$e" ]] || continue
      [[ " $KNOWN_ENGINES " == *" $e "* ]] || fail "--engines: unknown core '$e' (known: ${KNOWN_ENGINES// /, })"
      [[ "$listed" != *" $e "* ]] || fail "--engines: '$e' is named twice"
      listed+="$e "
      if [[ "$seen" != *" $e "* ]]; then
        ENGINES+=("$e")
        seen+="$e "
      fi
    done
    [[ "$listed" != " " ]] || fail "--engines names no core"
  fi
  if [[ "$WITH_SINGBOX" == 1 && "$seen" != *" singbox "* ]]; then
    ENGINES+=(singbox)
  fi
}

has_engine() { [[ " ${ENGINES[*]} " == *" $1 "* ]]; }

# check_hysteria_flags: --hysteria-domain and --hysteria-email before anything
# is spent (the bootstrap token included). The e-mail is optional: the agent
# asks for the certificate without one (A-276). One Let's Encrypt refuses is
# refused here instead, where it still names the flag: an example domain or
# localhost (invalidContact) failed the first push hours later, in the journal.
# The name is refused the same way when no public CA can issue for it (the rule
# of acmeHostnameFor in the panel): an IP literal, or a single-label name. The
# panel's own command puts the node's address there, and a node registered by
# IP would otherwise start hysteria, fail to get a certificate and exit while
# the installer's last step, which asks about the agent, prints its banner.
check_hysteria_flags() {
  if [[ -n "$HY_DOMAIN" ]]; then
    if [[ "$HY_DOMAIN" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ || "$HY_DOMAIN" == *:* || "$HY_DOMAIN" != *.* ]]; then
      fail "--hysteria-domain '$HY_DOMAIN' is not a name a public CA can issue for (an IP literal, or a single-label name). Point a public FQDN at this node, set it as the node's address in the panel and re-issue the install command; or leave both hysteria flags off and write /etc/hysteria/config.yaml by hand."
    fi
  fi
  if [[ -n "$HY_EMAIL" ]]; then
    local domain="${HY_EMAIL##*@}"
    domain="${domain,,}"
    if [[ "$HY_EMAIL" != *@* || -z "$domain" || -z "${HY_EMAIL%@*}" ]]; then
      fail "--hysteria-email '$HY_EMAIL' is not an e-mail address. Leave the flag out to get the certificate without one."
    fi
    case "$domain" in
      example.com|example.net|example.org|localhost|*.localhost)
        fail "--hysteria-email '$HY_EMAIL': Let's Encrypt refuses addresses at $domain. Give a real address or leave the flag out." ;;
    esac
    if [[ -z "$HY_DOMAIN" ]]; then
      warn "--hysteria-email without --hysteria-domain does nothing: a node on an IP gets the panel's self-signed certificate."
    fi
  elif [[ -n "$HY_DOMAIN" ]]; then
    log "Hysteria certificate for $HY_DOMAIN is requested without an e-mail (--hysteria-email adds one)."
  fi
}

# check_xray_flags: the --xray-* flags, before anything is spent. They reach one
# place, the REALITY block core_flags_env writes, and only on a node with xray
# and with a private key to pre-seed from. Anywhere else they were read and
# dropped, and the install reported success while the xray adapter waited for a
# push. An operator who typed one meant the node to serve REALITY on boot, and a
# re-run of a command still in the scrollback costs less than noticing late.
# (The hysteria flags on a node without hysteria stay a silent no-op: the other
# choice, pinned by TestInstallerTakesTheSetAndTheFlagsFollowTheirCore.)
check_xray_flags() {
  [[ -n "$XR_FLAGS_GIVEN" ]] || return 0
  has_engine xray || fail "${XR_FLAGS_GIVEN# }: the REALITY pre-seed is written only on a node with xray. Add xray to --engines (this node gets: ${ENGINES[*]:-no core}) or drop the flag(s)."
  [[ -n "$XR_PRIVATE_KEY" ]] || fail "${XR_FLAGS_GIVEN# } needs --xray-reality-private-key: without it the agent starts no REALITY inbound and the rest of the pre-seed is never written."
}

# core_flags_env: the install flags of each core in the set, into the env. By
# the core, not by --protocol: --hysteria-domain acts on any node with
# hysteria, a REALITY key on any node with xray.
core_flags_env() {
  # Hysteria's identity from --hysteria-domain / --hysteria-email, so the
  # agent's rewrites of the hysteria config keep it (without these it fell back
  # to "your.domain.net" on the next write; caught live on the first install).
  if has_engine hysteria; then
    if [[ -n "$HY_DOMAIN" ]]; then echo "HYSTERIA_HOSTNAME=${HY_DOMAIN}" >> "$ENV_FILE"; fi
    if [[ -n "$HY_EMAIL" ]]; then echo "HYSTERIA_ACME_EMAIL=${HY_EMAIL}" >> "$ENV_FILE"; fi
  fi
  # Xray REALITY pre-filled from --xray-reality-*, so the adapter starts at once.
  # The private key alone decides, as it does in the agent (buildXrayConfig in
  # apps/node/main.go reads XRAY_REALITY_PRIVATE_KEY and nothing else): empty
  # short ids are a REALITY client sending an empty short id, which is valid.
  if has_engine xray && [[ -n "$XR_PRIVATE_KEY" ]]; then
    cat >> "$ENV_FILE" <<EOF
XRAY_REALITY_PRIVATE_KEY=${XR_PRIVATE_KEY}
XRAY_REALITY_SHORT_IDS=${XR_SHORT_IDS}
XRAY_REALITY_SERVER_NAMES=${XR_SERVER_NAMES}
XRAY_REALITY_DEST=${XR_DEST}
XRAY_PORT=${XR_PORT}
EOF
    log "Xray REALITY env populated (port=${XR_PORT}, sni=${XR_SERVER_NAMES})"
  fi
}

# run_bootstrap <engine> <scripts dir>: one core's bootstrap, in a process of
# its own, its output shown as it runs and kept. Returns the bootstrap's exit
# code; its last line (colours stripped) is left in BOOTSTRAP_LAST, which for a
# refusal is the `[fail]` line that says why.
#
# Called only as a condition (`if run_bootstrap ...`), so neither `set -e` nor
# the ERR trap ends the install on a core that failed: E32, 25.09, mieru failed
# on nl-01 and set -e took the agent's unit, ufw, fail2ban and the four other
# cores down with it, after the one-shot bootstrap token was already spent.
run_bootstrap() {
  local e="$1" dir="$2" out rc
  out=$(mktemp)
  bash "$dir/$(bootstrap_of "$e")" 2>&1 | tee "$out"
  rc=${PIPESTATUS[0]}
  BOOTSTRAP_LAST=$(sed 's/\x1b\[[0-9;]*m//g' "$out" | grep -v '^[[:space:]]*$' | tail -n 1)
  rm -f "$out"
  return "$rc"
}

# The cores that went on, and the ones that did not with the reason, filled by
# install_engines. core_ok <engine>: it is in the first list.
core_ok() { [[ " ${INSTALLED_ENGINES[*]} " == *" $1 "* ]]; }

# cores_summary: the lines the end of the install prints about the cores, one
# per failed core with the command that puts it on later.
cores_summary() {
  local i
  printf '  Cores        %s\n' "${INSTALLED_ENGINES[*]:-no cores installed, add them from the node page}"
  if core_ok mtprotoproxy; then
    printf '  mtprotoproxy this installer opens NO port for it: open the tcp port of the profile'"'"'s inbound yourself (2084 until one is pushed)\n'
  fi
  for i in "${!FAILED_ENGINES[@]}"; do
    printf '  FAILED       %s: %s\n' "${FAILED_ENGINES[$i]}" "${FAILED_REASONS[$i]}"
    printf '               install later: sudo bash %s/apps/node/scripts/%s --restart-agent\n' \
      "$ICESLAB_NODE_DIR" "$(bootstrap_of "${FAILED_ENGINES[$i]}")"
  done
}

# install_engines <scripts dir>: the bootstrap of every core in ENGINES, in
# order. Each installs its core and writes its own block of the env (see
# lib/node-env.sh there), so nothing about a core is repeated in this file.
#
# A core that fails does not stop the install: the others, the agent and its
# unit still go on, the node reports what it runs, and the end of the install
# names the failed core, why, and how to add it later (E32). Its exit code is
# the install's, non-zero, but the node is up.
#
# A checkout from before that (no lib/node-env.sh) has bootstraps that only
# install: it gets the first core alone, wired by legacy_primary_env below, and
# a warning that says what fixes it.
install_engines() {
  local dir="$1" e
  INSTALLED_ENGINES=()
  FAILED_ENGINES=()
  FAILED_REASONS=()
  BOOTSTRAP_LAST=""
  if [[ ${#ENGINES[@]} -eq 0 ]]; then
    log "No core named: the agent alone, its cores come from the node page"
    return 0
  fi
  if [[ ! -f "$dir/lib/node-env.sh" ]]; then
    warn "the checkout at $ICESLAB_NODE_DIR ($ICESLAB_NODE_REF) predates --engines: its bootstraps do not wire their core into the agent"
    warn "installing only one core, ${ENGINES[0]}, wired by this installer"
    if [[ ${#ENGINES[@]} -gt 1 ]]; then
      warn "NOT installed: ${ENGINES[*]:1}"
    fi
    warn "to fix: rerun this installer with ICESLAB_NODE_REF=main, or on this node"
    warn "  git -C $ICESLAB_NODE_DIR fetch --depth 1 origin main && git -C $ICESLAB_NODE_DIR reset --hard FETCH_HEAD"
    warn "  and then for each missing core: sudo bash $dir/bootstrap-<core>.sh --restart-agent"
    warn "  (rebuilding the agent from that checkout by hand needs Go: this installer put it in /usr/local/go;"
    warn "  a node where 'go' is missing gets it back by rerunning this installer,"
    warn "  or by unpacking go${GO_VERSION:-${GO_PINNED_VERSION:-1.27.3}} there and linking /usr/local/go/bin/go into /usr/local/bin)"
    LEGACY_CHECKOUT=1
    if run_bootstrap "${ENGINES[0]}" "$dir"; then
      legacy_primary_env
      INSTALLED_ENGINES+=("${ENGINES[0]}")
    else
      warn "core ${ENGINES[0]} failed: ${BOOTSTRAP_LAST:-no output}"
      FAILED_ENGINES+=("${ENGINES[0]}")
      FAILED_REASONS+=("${BOOTSTRAP_LAST:-no output}")
    fi
    return 0
  fi
  for e in "${ENGINES[@]}"; do
    log "Core $e: $(bootstrap_of "$e")"
    if run_bootstrap "$e" "$dir"; then
      INSTALLED_ENGINES+=("$e")
    else
      warn "core $e failed: ${BOOTSTRAP_LAST:-no output}; the install goes on without it"
      FAILED_ENGINES+=("$e")
      FAILED_REASONS+=("${BOOTSTRAP_LAST:-no output}")
    fi
  done
}

# legacy_primary_env: what this installer wrote for the one core an old
# checkout installs, before the bootstraps wrote it themselves. For an old
# checkout ONLY (install_engines); delete once no supported release lacks
# lib/node-env.sh. Keyed by --protocol when given (shadowsocks has its own
# config), else by that core.
legacy_primary_env() {
  case "${PROTOCOL:-${ENGINES[0]}}" in
    hysteria)
      {
        echo "HYSTERIA_BINARY=/usr/local/bin/hysteria"
        echo "HYSTERIA_CONFIG=/etc/hysteria/config.yaml"
        echo "HYSTERIA_AUTH_PORT=9000"
        echo "HYSTERIA_STATS_LISTEN=127.0.0.1:9999"
        echo "HYSTERIA_STATS_SECRET=$(openssl rand -hex 24 2>/dev/null || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
        # The unit exists only where the ACME branch below writes it.
        if [[ -n "$HY_DOMAIN" && -n "$HY_EMAIL" ]]; then echo "HYSTERIA_SERVICE_UNIT=hysteria"; fi
      } >>"$ENV_FILE" ;;
    xray)
      printf 'XRAY_BINARY=/usr/local/bin/xray\nXRAY_CONFIG=/usr/local/etc/xray/config.json\n' >>"$ENV_FILE" ;;
    shadowsocks)
      printf 'XRAY_BINARY=/usr/local/bin/xray\nSHADOWSOCKS_CONFIG=/etc/xray/shadowsocks.json\n' >>"$ENV_FILE" ;;
    naive)
      printf 'CADDY_NAIVE_BIN=/usr/local/bin/caddy-naive\nNAIVE_CONFIG=/etc/caddy/Caddyfile\n' >>"$ENV_FILE" ;;
    mtproto)
      printf 'MTG_BINARY=/usr/local/bin/mtg\nMTG_CONFIG=/etc/mtg/config.toml\n' >>"$ENV_FILE" ;;
    mieru)
      printf 'MITA_BINARY=/usr/local/bin/mita\nMITA_CONFIG=/etc/mita/server.json\n' >>"$ENV_FILE" ;;
    singbox|tuic|anytls|shadowtls)
      printf 'SINGBOX_BINARY=/usr/local/bin/sing-box\nSINGBOX_CERT=/etc/sing-box/cert.pem\nSINGBOX_KEY=/etc/sing-box/key.pem\n' >>"$ENV_FILE" ;;
    amneziawg) ;; # the agent finds awg on its own
    wireguard) ;; # bootstrap-wireguard.sh writes its block
  esac
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    # The older spelling of a core: adds the one this protocol runs on.
    --protocol)      PROTOCOL="$2"; shift 2 ;;
    --payload)     PAYLOAD=$(resolve_payload "$2"); shift 2 ;;
    --payload-file)  PAYLOAD=$(resolve_payload "@$2"); shift 2 ;;
    --panel-url)     PANEL_URL="${2%/}"; shift 2 ;;
    # --bootstrap exposes the token in /proc/cmdline; prefer --bootstrap-file
    # in non-trusted environments (shared VPS, audit-logged hosts).
    --bootstrap)         BOOTSTRAP_TOKEN="$2"; shift 2 ;;
    --bootstrap-file)    BOOTSTRAP_TOKEN=$(resolve_bootstrap "$2"); shift 2 ;;
    --port)          NODE_PORT="$2"; shift 2 ;;
    # Hysteria 2: the ACME name and e-mail for the agent's env (E34: nothing
    # is configured or started here any more).
    --hysteria-domain)         HY_DOMAIN="$2"; shift 2 ;;
    --hysteria-email)          HY_EMAIL="$2"; shift 2 ;;
    --hysteria-masquerade-url) HY_MASQUERADE_URL="$2"; shift 2 ;;
    --hysteria-obfs-password)  HY_OBFS_PASSWORD="$2"; shift 2 ;;
    # Port-hopping iptables redirect range. Accepts `START-END` (hyphen).
    # Pass empty string to disable port-hopping on this node (then iptables
    # stays untouched).
    --hysteria-port-range)     HY_PORT_RANGE="$2"; shift 2 ;;
    # Xray REALITY: pre-fill env so the adapter starts immediately
    # Each is noted in XR_FLAGS_GIVEN for check_xray_flags.
    --xray-reality-private-key)  XR_PRIVATE_KEY="$2"; XR_FLAGS_GIVEN="$XR_FLAGS_GIVEN $1"; shift 2 ;;
    --xray-reality-short-ids)    XR_SHORT_IDS="$2"; XR_FLAGS_GIVEN="$XR_FLAGS_GIVEN $1"; shift 2 ;;
    --xray-reality-server-names) XR_SERVER_NAMES="$2"; XR_FLAGS_GIVEN="$XR_FLAGS_GIVEN $1"; shift 2 ;;
    --xray-reality-dest)         XR_DEST="$2"; XR_FLAGS_GIVEN="$XR_FLAGS_GIVEN $1"; shift 2 ;;
    --xray-port)                 XR_PORT="$2"; XR_FLAGS_GIVEN="$XR_FLAGS_GIVEN $1"; shift 2 ;;
    # Re-installation flow on a VPS that already hosts a previous agent:
    #   --reset      : wipe prior state silently before installing
    #   --uninstall  : wipe prior state and exit (no install)
    # Without either flag, a detected prior install triggers an interactive
    # "overwrite? [y/N]" prompt; non-interactive runs (no tty) abort.
    --reset)         RESET=1; shift ;;
    --uninstall)     UNINSTALL=1; shift ;;
    # In-place update of the agent binary, state kept, see UPGRADE IN PLACE.
    --upgrade)       UPGRADE=1; shift ;;
    # With --uninstall: leave the cores on the machine (the behaviour before
    # E41), for an operator who keeps them themselves.
    --keep-cores)    KEEP_CORES=1; shift ;;
    --panel-ip)      PANEL_IP="$2"; shift 2 ;;
    # Zashchita (hardening): see the HARDEN_UFW/FAIL2BAN block above.
    --harden-ufw)         HARDEN_UFW=1; shift ;;
    --fail2ban)           FAIL2BAN=1; shift ;;
    --realistic-fallback) REALISTIC_FALLBACK=1; shift ;;
    --ssh-allowlist)      SSH_ALLOWLIST="$2"; shift 2 ;;
    --ssh-port)           SSH_PORT="$2"; shift 2 ;;
    --core-source)        ICESLAB_CORE_SOURCE="$2"; shift 2 ;;
    # The cores this node gets, comma-separated, in any order:
    # xray,singbox,hysteria,amneziawg,mtproto,mtprotoproxy,wireguard,mieru,naive. See resolve_engines.
    --engines)            ENGINES_ARG="$2"; ENGINES_GIVEN=1; shift 2 ;;
    # The old spelling of adding singbox, still accepted.
    --with-singbox)       WITH_SINGBOX=1; shift ;;
    # Caught above when the script is a file; here for the one that is a pipe.
    -h|--help)
      print_help
      exit 0
      ;;
    *) fail "Unknown arg: $1" ;;
  esac
done

# ───── -2. The values of the flags, before anything is touched ─────
# Nothing above this line has done more than define and read arguments, and
# nothing here touches the machine, so --help, a typo in a flag and a value
# refused here cost nothing on any host, root or not, and never the one-shot
# bootstrap token. --uninstall skips them: an install-only flag standing between
# the operator and an uninstall is the same mistake as spending the token.
if [[ $UPGRADE -eq 1 ]]; then
  # An upgrade keeps what the node is registered with: a payload, a bootstrap
  # token, a reset or an uninstall alongside it is a different operation, and
  # running one as the other would wipe or re-register a node meant to be kept.
  [[ $RESET -eq 0 && $UNINSTALL -eq 0 ]] || fail "--upgrade cannot be combined with --reset or --uninstall"
  [[ -z "$PAYLOAD" && -z "$PANEL_URL" && -z "$BOOTSTRAP_TOKEN" ]] \
    || fail "--upgrade keeps the node's registration: no --payload, --panel-url or --bootstrap with it"
fi

if [[ $UNINSTALL -eq 0 ]]; then
  # --ssh-port picks the port every SSH firewall rule opens AND the one the
  # fail2ban jail watches. A value that is not a port makes ufw refuse each rule
  # SILENTLY (they all end in `|| true`), and then `ufw --force enable` comes up
  # with no SSH rule at all.
  case "$SSH_PORT" in
    ''|*[!0-9]*) fail "--ssh-port must be a number (got: $SSH_PORT)" ;;
  esac
  if [[ "$SSH_PORT" -lt 1 || "$SSH_PORT" -gt 65535 ]]; then
    fail "--ssh-port out of range 1..65535 (got: $SSH_PORT)"
  fi

  case "$ICESLAB_CORE_SOURCE" in
    panel|panel-only|github) export ICESLAB_CORE_SOURCE ;;
    *) fail "--core-source: '$ICESLAB_CORE_SOURCE' is not one of panel, panel-only, github" ;;
  esac

  # The cores come from --engines; --protocol (the older spelling) is optional
  # and adds its core. Nothing named at all: the agent alone (25.09), no menu.
  case "$PROTOCOL" in
    ""|hysteria|xray|amneziawg|wireguard|naive|shadowsocks|mtproto|mieru|tuic|anytls|shadowtls) ;;
    *)  fail "Unknown protocol: $PROTOCOL (valid: hysteria|xray|amneziawg|wireguard|naive|shadowsocks|mtproto|mieru|tuic|anytls|shadowtls)" ;;
  esac
  resolve_engines
  check_hysteria_flags
  check_xray_flags
fi

# ───── -1. Everything that touches the machine starts here ─────
[[ $EUID -eq 0 ]] || fail "Must run as root (sudo bash $0)"

banner

# flock against concurrent runs, and a wait for a running apt: do_uninstall
# needs both as much as an install does.
exec 9>/var/run/iceslab-node-install.lock || fail "cannot open install lockfile"
if ! flock -n 9; then
  fail "another install-iceslab-node.sh is already running. Wait, or remove /var/run/iceslab-node-install.lock if you're sure it crashed."
fi
wait_for_apt

# ───── Uninstall fast-path ─────
# Run BEFORE bootstrap-token redemption, otherwise `--uninstall` would
# pointlessly consume a one-shot bootstrap token.
if [[ $UNINSTALL -eq 1 ]]; then
  # Not gated on the agent any more: a machine an older --uninstall left with
  # its cores has no agent and still is not clean (E41).
  log "Uninstalling iceslab-node"
  uninstall_all
  ok "Uninstall complete. Rerun install-iceslab-node.sh to set up a fresh agent."
  exit 0
fi

# ───── The existing-install decision, before the token is spent ─────
# Detect a prior installation. The env file is the canonical marker: if
# it's there, the agent has at least been bootstrapped against some panel
# before. Re-using it against a different (or freshly-rebuilt) panel is the
# top source of "panel can't reach node" support tickets, because the old
# server cert won't validate against the new panel CA.
#
# The question and the refusal come here, ahead of the redemption below: every
# way out of the decision but "yes" stops the install, and a stopped install that
# had already redeemed the one-shot token left the operator re-running the same
# command with --reset into "token already consumed", which reads as an expiry.
# Only the DECISION is here; the wipe stays at step 0, after the panel has
# answered, because it is destructive.
EXISTING_INSTALL=0
if [[ -f /etc/iceslab-node/env || -x /usr/local/bin/iceslab-node ]]; then
  EXISTING_INSTALL=1
fi
if [[ $UPGRADE -eq 1 ]]; then
  # Needs the install it upgrades: the env file is what the agent runs on, and
  # without it this would be a fresh install that spends no token and asks no
  # payload.
  if [[ ! -f /etc/iceslab-node/env || ! -x /usr/local/bin/iceslab-node ]]; then
    fail "--upgrade: no installed agent here (/etc/iceslab-node/env and /usr/local/bin/iceslab-node). Install first, without --upgrade."
  fi
fi
confirm_reinstall

# The URL carries the one-shot token, and a curl argument is readable by any
# local user in `ps` for as long as curl runs. It goes in as a curl config on
# stdin instead. A `"`, a `\` or a control character would break out of the
# config line, so such a URL is refused (a token is base64url, a panel URL has
# none of them). Prints the http_code, like the plain `-w` did.
redeem_bootstrap_request() {
  local url="$1" out="$2"
  case "$url" in
    *[\"\\[:cntrl:]]*) return 1 ;;
  esac
  printf 'url = "%s"\n' "$url" \
    | curl -K - --proto '=https' --max-redirs 0 -sS -o "$out" -w '%{http_code}'
}

# If both --panel-url and --bootstrap given, redeem the bootstrap token to
# fetch the full payload from panel over HTTP. This is the recommended flow:
# it sidesteps the 4 KB TTY paste limit because the long payload travels
# over a plain HTTP body, not through the user's shell.
if [[ -n "$BOOTSTRAP_TOKEN" && -n "$PANEL_URL" ]]; then
  log "Redeeming bootstrap token at $PANEL_URL"
  TMP_PAYLOAD=$(mktemp)
  # No -f here. With `curl -f ... || echo 000`, -f makes curl exit non-zero
  # on HTTP 4xx/5xx, which triggered the `|| echo 000` and appended "000" to
  # whatever http_code -w already wrote, so "410" became "410000" and missed
  # the case-410 branch, falling through to "*" with a misleading "Unexpected
  # HTTP 410000". Drop -f so curl exits 0 on every reply that was actually
  # parsed (we use http_code to distinguish); the separate || fallback covers
  # only the network-down case where curl couldn't connect at all.
  # --proto =https forbids the URL from being http://; --max-redirs 0
  # blocks an attacker-controlled redirect that would otherwise let
  # `--panel-url http://attacker/` 302 to the real panel and MITM the
  # mTLS keypair handoff. Operator who genuinely needs to hit a panel
  # over plain HTTP for a one-off test can pass --panel-url-allow-http
  # (not implemented; revisit if anyone asks).
  case "$PANEL_URL" in
    https://*) ;;
    *) fail "--panel-url must start with https:// (got: $PANEL_URL)" ;;
  esac
  HTTP_CODE=$(redeem_bootstrap_request "$PANEL_URL/api/internal/bootstrap/$BOOTSTRAP_TOKEN" "$TMP_PAYLOAD" 2>/dev/null) || HTTP_CODE="000"
  case "$HTTP_CODE" in
    200) PAYLOAD=$(tr -d '\n\r \t' < "$TMP_PAYLOAD"); rm -f "$TMP_PAYLOAD" ;;
    404) rm -f "$TMP_PAYLOAD"; fail "Bootstrap token not found at $PANEL_URL: typo or expired+purged" ;;
    410) rm -f "$TMP_PAYLOAD"; fail "Bootstrap token already consumed or expired: issue a fresh one in the panel UI" ;;
    409) fail "The panel refused this node's core versions: $(cat "$TMP_PAYLOAD"; rm -f "$TMP_PAYLOAD"). The token is still valid." ;;
    000) rm -f "$TMP_PAYLOAD"; fail "Cannot reach panel at $PANEL_URL: check the URL, TLS cert, firewall" ;;
    *)   rm -f "$TMP_PAYLOAD"; fail "Unexpected HTTP $HTTP_CODE from panel: see panel logs" ;;
  esac
  log "Bootstrap successful: fetched ${#PAYLOAD} bytes of payload"
elif [[ -n "$BOOTSTRAP_TOKEN" || -n "$PANEL_URL" ]]; then
  fail "--panel-url and --bootstrap must be passed TOGETHER (got only one)"
fi

prompt_payload() {
  cat <<'EOF'

The panel issued a one-time base64 payload when you created this Node; it
contains the mTLS keypair. Find it in the panel UI: Nodes > Create node >
the modal that pops up after submit.

Two ways to enter it here:

  1. Paste the base64 string directly. Works only for payloads under
     ~4 KB; Linux TTY truncates longer pastes at 4096 bytes. Real
     payloads are ~6-7 KB, so this almost never works.

  2. Save the payload to a file first (download via panel UI button, or
     scp from your laptop, or `cat > /tmp/payload.b64` if your terminal
     allows). Then enter `@/path/to/file` here: the script reads the
     file content directly without any TTY buffering.

EOF
  local input
  read -rp "Payload (or @/path/to/file): " input </dev/tty || fail "no /dev/tty; pass --payload explicitly"
  PAYLOAD=$(resolve_payload "$input")
  if [[ -z "$PAYLOAD" ]]; then
    fail "empty payload"
  fi
  # Sanity-check length: real payload is base64 of a ~3 KB JSON, so >=4 KB
  # base64. Anything shorter is almost certainly truncated and we'll fail
  # later with a confusing JSON-decode error. Warn now.
  if [[ ${#PAYLOAD} -lt 4000 ]]; then
    warn "payload is only ${#PAYLOAD} chars; typical payloads are 6-7 KB."
    warn "If you pasted directly into the terminal, you likely hit the 4096-byte"
    warn "TTY paste limit. Re-run with --payload @/path/to/file for the full thing."
  fi
}

# ───── 0. Existing-install handling ─────
# The wipe itself, after the payload is in hand and before anything is written.
# The decision to wipe was taken above, before the token.
# The SSH port (and allowlist) the previous install put into ufw, read before the
# wipe takes the env file: the firewall step removes those rules when the port moved.
PREV_SSH_PORT=""
PREV_SSH_ALLOWLIST=""
if [[ -f /etc/iceslab-node/env ]]; then
  PREV_SSH_PORT="$(sed -n 's/^SSH_PORT=//p' /etc/iceslab-node/env | tail -n 1)"
  PREV_SSH_ALLOWLIST="$(sed -n 's/^SSH_ALLOWLIST=//p' /etc/iceslab-node/env | tail -n 1)"
  [[ "$PREV_SSH_PORT" =~ ^[0-9]+$ ]] || PREV_SSH_PORT=""
fi
if [[ $EXISTING_INSTALL -eq 1 && $UPGRADE -eq 0 ]]; then
  do_uninstall
fi

LEGACY_CHECKOUT=0

step "Prerequisites"
. /etc/os-release
case "${ID:-}" in
  ubuntu|debian) ;;
  *) fail "Only Ubuntu/Debian supported here" ;;
esac
ok "$PRETTY_NAME · cores: ${ENGINES[*]:-none, the agent alone}"

# --upgrade skips the host setup (swap, kernel tuning, OS packages): the node
# has had it, and only the agent binary changes.
if [[ $UPGRADE -eq 0 ]]; then

# RAM / swap check, same insurance as install-iceslab.sh. Go build itself is
# light, but the protocol bootstrap scripts (xcaddy compile for Naive, DKMS
# build for AmneziaWG) can spike past 1 GB. Tiny VPS without swap gets killed.
TOTAL_RAM_MB=$(free -m | awk '/^Mem:/ {print $2}')
CURRENT_SWAP_MB=$(free -m | awk '/^Swap:/ {print $2}')
ok "RAM: ${TOTAL_RAM_MB} MB · swap: ${CURRENT_SWAP_MB} MB"

if [[ "$TOTAL_RAM_MB" -lt 1500 && "$CURRENT_SWAP_MB" -lt 500 ]]; then
  if [[ "${SKIP_SWAP:-0}" == "1" ]]; then
    warn "RAM=${TOTAL_RAM_MB} MB, no swap; protocol bootstrap may OOM (Naive xcaddy especially)."
  else
    SWAP_SIZE=${SWAP_SIZE_MB:-2048}
    log "Creating ${SWAP_SIZE} MB swap at /swapfile"
    # Re-run safe: a leftover active /swapfile makes dd/fallocate fail with
    # "Text file busy". Disable + remove it first (only /swapfile, never any
    # distro-default swap like /swap.img).
    if [[ -e /swapfile ]]; then
      swapoff /swapfile 2>/dev/null || true
      rm -f /swapfile
    fi
    if ! fallocate -l "${SWAP_SIZE}M" /swapfile 2>/dev/null; then
      dd if=/dev/zero of=/swapfile bs=1M count="${SWAP_SIZE}" status=none
    fi
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
    swapon /swapfile
    grep -q "^/swapfile" /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    sysctl -w vm.swappiness=10 >/dev/null
    ok "swap online: $(free -h | awk '/^Swap:/ {print $2}')"
  fi
fi

# ───── network tuning (QUIC buffers + BBR) ─────
# Hysteria2 and TUIC ride QUIC over UDP; the distro-default net.core.rmem_max
# (~208 KiB) caps quic-go's receive buffer and throttles throughput on high-BDP
# (fast + distant) links, so cross-continent nodes feel slow despite headroom.
# Raise the UDP socket buffers and switch qdisc/congestion control to fq + BBR
# (also helps the TCP/REALITY paths). Idempotent drop-in, reboot-persistent;
# every step guarded so a built-in-BBR kernel or a headless box never aborts.
SYSCTL_DROPIN=/etc/sysctl.d/99-iceslab.conf
log "Tuning kernel network buffers + BBR (drop-in $SYSCTL_DROPIN)"
cat > "$SYSCTL_DROPIN" <<'EOF'
# Iceslab node network tuning. Managed by install-iceslab-node.sh.
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
EOF
sysctl -p "$SYSCTL_DROPIN" >/dev/null 2>&1 || true
# default_qdisc only affects qdiscs created after this point (a reboot). Swap the
# live default-route interface to fq now so BBR is active without a reboot.
_ICE_IFACE="$(ip route show default 2>/dev/null | awk '/default/ {print $5; exit}')"
if [[ -n "$_ICE_IFACE" ]]; then
  tc qdisc replace dev "$_ICE_IFACE" root fq >/dev/null 2>&1 || true
fi
ok "network tuning applied (rmem/wmem 16 MiB, fq + BBR)"

# ───── 2a. OS upgrade ─────
# Pull pending security + package updates before laying down node-agent.
# Opt-in: dist-upgrade is intrusive on alpha (reboots kernel, restarts sshd).
# Pass DO_OS_UPGRADE=1 if you actually want it; default is now off.
if [[ "${DO_OS_UPGRADE:-0}" == "1" ]]; then
  log "Upgrading OS packages (apt-get update + dist-upgrade)"
  apt_update
  "${APT_ENV[@]}" apt-get "${APT_OPTS[@]}" dist-upgrade -y
  "${APT_ENV[@]}" apt-get "${APT_OPTS[@]}" autoremove -y
fi

fi # UPGRADE -eq 0

# ───── 2b. Prereqs ─────
# `unzip` is required by the XTLS/Xray-install bootstrap (step 4 for xray
# and shadowsocks). When apt doesn't have unzip preinstalled, that script
# tries to install it itself and fails with "Installation of unzip failed,
# please check your network" on fresh Ubuntu 24.04 minimal images. Pulling
# it eagerly here makes the xray bootstrap a no-op for the unzip dep.
#
# Force `apt-get update` first even when DO_OS_UPGRADE=0. Ubuntu cloud
# images ship with a stale apt list (the cache from the image-build day),
# and `apt install <new package>` fails with "Unable to locate package"
# until the list is refreshed. Refresh is cheap (~3-5 sec on a fresh
# VPS) so always-on is the right default.
if [[ $UPGRADE -eq 1 ]] && command -v git >/dev/null && command -v curl >/dev/null; then
  log "git and curl are there; no package work for an upgrade"
else
  log "Refreshing apt package list"
  apt_update
  log "Installing apt prereqs"
  "${APT_ENV[@]}" apt-get "${APT_OPTS[@]}" install -y git curl ca-certificates ufw unzip
fi

# ───── 3. Go ─────
# The agent's toolchain, the same as `toolchain` in apps/node/go.mod and as
# CI, release.yml and the agent's Dockerfile; bootstrap_checks_test.go holds
# all of them to go.mod. A Go older than this would only download it again on
# the first `go build` (GOTOOLCHAIN=auto), from proxy.golang.org, which a node
# behind a filtered network may not reach; so the installer puts this one on.
#
# The archive is checked against the sha256 go.dev publishes for it (the
# "sha256" of https://go.dev/dl/?mode=json&include=all). Another version
# comes only with its sum: GO_VERSION and GO_SHA256 together, or neither.
GO_PINNED_VERSION=1.27.3
declare -A GO_PINNED_SHA256=(
  [amd64]=65efbc80fdc1fa2cd2631cad5b481777a68e8725f34e89f50fc6ac714e379b40
  [arm64]=a06e99309dbcbdca1a8ccd2282c3ee146e55930886e26b4f1193269587165f49
)
if [[ -n "${GO_VERSION:-}" && -z "${GO_SHA256:-}" ]] || [[ -z "${GO_VERSION:-}" && -n "${GO_SHA256:-}" ]]; then
  fail "GO_VERSION and GO_SHA256 go together: a Go without its checksum is not installed"
fi
GO_VERSION=${GO_VERSION:-$GO_PINNED_VERSION}
NEED_GO=true
if command -v go >/dev/null; then
  CUR=$(go version | awk '{print $3}' | sed 's/^go//')
  if [[ "$(printf '%s\n' "$GO_VERSION" "$CUR" | sort -V | head -1)" == "$GO_VERSION" ]]; then
    NEED_GO=false
  fi
fi
if $NEED_GO; then
  ARCH=$(dpkg --print-architecture)
  case "$ARCH" in
    amd64) GO_ARCH=amd64 ;;
    arm64) GO_ARCH=arm64 ;;
    *) fail "Unsupported arch: $ARCH" ;;
  esac
  GO_WANT_SHA=${GO_SHA256:-${GO_PINNED_SHA256[$GO_ARCH]}}
  log "Installing Go $GO_VERSION"
  TMPDL=$(mktemp -d)
  curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${GO_ARCH}.tar.gz" -o "${TMPDL}/go.tar.gz"
  GO_GOT_SHA=$(sha256sum "${TMPDL}/go.tar.gz" | awk '{print $1}')
  if [[ "$GO_GOT_SHA" != "$GO_WANT_SHA" ]]; then
    rm -rf "$TMPDL"
    fail "Go ${GO_VERSION} archive checksum mismatch: got ${GO_GOT_SHA}, expected ${GO_WANT_SHA}"
  fi
  rm -rf /usr/local/go
  tar -C /usr/local -xzf "${TMPDL}/go.tar.gz"
  rm -rf "$TMPDL"
fi
export PATH=/usr/local/go/bin:$PATH

# Persist `go` in PATH for future SSH sessions: symlink into /usr/local/bin
# (which is on every distro's default PATH) so admins can rebuild the agent
# manually after a `git pull` without having to re-run install-iceslab-node.sh.
ln -sf /usr/local/go/bin/go /usr/local/bin/go
ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt

# Moves an existing checkout to REF (branch, tag or commit SHA). After a
# `git fetch origin <ref>` the fetched commit is FETCH_HEAD whatever the ref is;
# `origin/<ref>` exists only for a branch, and resetting to it with `|| true`
# used to build the OLD checkout silently for a tag or a SHA. Any failure stops.
update_checkout() {
  local dir=$1 ref=$2
  git -C "$dir" fetch --depth 1 origin "$ref" ||
    fail "cannot fetch '$ref' from origin: not a branch, a tag or a commit the remote serves. Pass a branch or a tag as ICESLAB_NODE_REF (and the commit as ICESLAB_NODE_REF_SHA to pin it)."
  git -C "$dir" reset --hard FETCH_HEAD ||
    fail "cannot reset $dir to the fetched '$ref'"
}

# clone_checkout <dir> <repo> <ref>: a first checkout of a branch, a tag or a full
# commit SHA. `git clone --branch` takes no SHA (the panel's install command
# names the commit it was built from), so a SHA is fetched into an empty repo.
clone_checkout() {
  local dir=$1 repo=$2 ref=$3
  if [[ "$ref" =~ ^[0-9a-f]{40}$ ]]; then
    git init -q "$dir" && git -C "$dir" remote add origin "$repo" || fail "cannot start a checkout in $dir"
    update_checkout "$dir" "$ref"
  else
    git clone --depth 1 --branch "$ref" "$repo" "$dir"
  fi
}

step "Source checkout (${ICESLAB_NODE_REF})"
if [[ ! -d "$ICESLAB_NODE_DIR/.git" ]]; then
  log "Cloning $ICESLAB_NODE_REPO@$ICESLAB_NODE_REF"
  clone_checkout "$ICESLAB_NODE_DIR" "$ICESLAB_NODE_REPO" "$ICESLAB_NODE_REF"
else
  log "Updating existing checkout"
  # Refuse to nuke an operator-edited checkout silently. See the same
  # guard in install-iceslab.sh for the full rationale.
  if ! git -C "$ICESLAB_NODE_DIR" diff --quiet HEAD -- 2>/dev/null ||
     ! git -C "$ICESLAB_NODE_DIR" diff --quiet --cached HEAD -- 2>/dev/null; then
    if [[ "${FORCE_RESET:-0}" != "1" ]]; then
      fail "Checkout at $ICESLAB_NODE_DIR has uncommitted changes. Re-run with FORCE_RESET=1 to discard them, or stash before retrying."
    fi
    log "FORCE_RESET=1: discarding local edits in $ICESLAB_NODE_DIR"
  fi
  update_checkout "$ICESLAB_NODE_DIR" "$ICESLAB_NODE_REF"
fi

# See install-iceslab.sh for the threat model. Pin SHA for prod.
if [[ -n "${ICESLAB_NODE_REF_SHA:-}" ]]; then
  actual_sha=$(git -C "$ICESLAB_NODE_DIR" rev-parse HEAD)
  if [[ "$actual_sha" != "$ICESLAB_NODE_REF_SHA" ]]; then
    fail "ICESLAB_NODE_REF_SHA mismatch: tag $ICESLAB_NODE_REF resolved to $actual_sha, expected $ICESLAB_NODE_REF_SHA. Tag may have been re-pointed upstream; abort."
  fi
  ok "commit SHA verified ($actual_sha)"
fi

step "Build node-agent (Go, static)"
cd "$ICESLAB_NODE_DIR/apps/node"
# The version the agent reports (A-202): the release tag when the checkout is
# one, else the short commit. Without -X it said "dev" on every node, and an
# SSH update is this same rebuild. A shallow fetch of a tag by name leaves no
# local tag for `git describe`, so a ref that is a release tag counts as well;
# the shape check keeps anything else out of -ldflags.
AGENT_VERSION=$(git -C "$ICESLAB_NODE_DIR" describe --tags --exact-match HEAD 2>/dev/null || true)
if [[ -z "$AGENT_VERSION" && "$ICESLAB_NODE_REF" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
  AGENT_VERSION=$ICESLAB_NODE_REF
fi
if [[ ! "$AGENT_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
  AGENT_VERSION=$(git -C "$ICESLAB_NODE_DIR" rev-parse --short=7 HEAD 2>/dev/null || echo dev)
fi
AGENT_OUT=/usr/local/bin/iceslab-node
# An upgrade builds beside the running binary and renames it over: the new file
# is complete when it appears, and a failed build leaves the working agent alone.
# It also builds on a node that is serving clients: one thread, lowest CPU and
# I/O priority, so the build does not starve the cores and the cascade chain.
BUILD_PREFIX=(env)
if [[ $UPGRADE -eq 1 ]]; then
  AGENT_OUT=/usr/local/bin/iceslab-node.new
  command -v nice >/dev/null && BUILD_PREFIX=(nice -n 19 env)
  if command -v ionice >/dev/null; then BUILD_PREFIX=(ionice -c 3 "${BUILD_PREFIX[@]}"); fi
  BUILD_PREFIX+=(GOMAXPROCS=1)
fi
CGO_ENABLED=0 "${BUILD_PREFIX[@]}" go build -trimpath -ldflags="-s -w -X main.version=${AGENT_VERSION}" -o "$AGENT_OUT" .
chmod +x "$AGENT_OUT"
if [[ $UPGRADE -eq 1 ]]; then
  # The binary being replaced is kept: the check after the restart puts it back
  # when the new agent fails, and an operator can by hand (UPGRADE IN PLACE).
  if [[ -x /usr/local/bin/iceslab-node ]]; then
    cp -p /usr/local/bin/iceslab-node /usr/local/bin/iceslab-node.prev.tmp &&
      mv -f /usr/local/bin/iceslab-node.prev.tmp /usr/local/bin/iceslab-node.prev ||
      warn "cannot keep the previous binary as /usr/local/bin/iceslab-node.prev: a failed upgrade will not roll back"
  fi
  mv -f "$AGENT_OUT" /usr/local/bin/iceslab-node
fi
ok "built /usr/local/bin/iceslab-node ${AGENT_VERSION} ($(stat -c %s /usr/local/bin/iceslab-node) bytes)"

install_chain_logrotate

if [[ $UPGRADE -eq 1 ]]; then
  upgrade_tail
  exit 0
fi

# The core versions the panel chose for this node, as defaults for the
# bootstrap scripts below; an explicit env pair still wins.
apply_core_versions_from_payload /usr/local/bin/iceslab-node

step "Environment file (/etc/iceslab-node/env)"
ENV_DIR=/etc/iceslab-node
mkdir -p "$ENV_DIR"

# ProtectSystem=strict in our systemd unit makes /etc read-only except for
# explicit ReadWritePaths. ReadWritePaths can't create directories, only
# permit writes inside existing ones, so we pre-create every per-protocol
# config dir here, even if the protocol isn't installed on this node.
mkdir -p /etc/xray /etc/hysteria /etc/amnezia/amneziawg /etc/caddy /etc/mtg /etc/mtprotoproxy /etc/mita /etc/sing-box /etc/wireguard
ENV_FILE="$ENV_DIR/env"

# The file is written BEFORE the cores go on: every bootstrap writes its own
# block into it, and a bootstrap that finds no env file takes the machine for
# one without an agent and writes nothing. What is written here is only what
# belongs to this install: the payload, the agent's address, and the flags.
#
# Honour --payload only if the env file doesn't exist OR the user passed one.
if [[ -n "$PAYLOAD" || ! -f "$ENV_FILE" ]]; then
  if [[ -z "$PAYLOAD" ]]; then
    if [[ -e /dev/tty ]]; then
      prompt_payload
    else
      fail "First-time install needs --payload <base64-blob> from panel (no /dev/tty for interactive prompt)"
    fi
  fi
  # A new payload is a new identity. The agent keeps its mTLS pair on disk
  # (tls/: node.crt, node.key, their .prev, pending.json) and prefers it to
  # NODE_PAYLOAD at start whenever it chains to the node's CA, so a pair left
  # from an earlier install against the same panel would override the payload
  # written here (A-124). --reset, the wipe prompt and --uninstall already
  # remove all of /etc/iceslab-node; this covers the install that finds no env
  # file and no binary but an old tls/ beside them.
  rm -rf "$ENV_DIR/tls"
  log "Writing $ENV_FILE"
  # Created 0600 BEFORE the payload goes in: a cat into a new file makes it
  # 0644 under the default umask, readable by anyone until the chmod below.
  install -m 0600 /dev/null "$ENV_FILE"
  cat > "$ENV_FILE" <<EOF
NODE_PAYLOAD=${PAYLOAD}
NODE_PORT=${NODE_PORT}
# The addresses the agent dials over IPv6 to decide whether this node leaves by
# IPv6 (any one connecting is enough). Uncomment to change the default:
# IPV6_EGRESS_PROBE_TARGETS=[2606:4700:4700::1111]:443,[2001:4860:4860::8888]:443
EOF
  if [[ -n "$NODE_HOST" ]]; then
    echo "NODE_HOST=${NODE_HOST}" >> "$ENV_FILE"
  fi
  # Zashchita (hardening): record realistic-fallback intent for the agent.
  # The agent reads REALISTIC_FALLBACK when generating the REALITY/Caddy
  # fallback so an active probe hits a real-looking site instead of a bare
  # reset. Default 0 = off.
  if [[ "$REALISTIC_FALLBACK" == "1" ]]; then
    echo "REALISTIC_FALLBACK=1" >> "$ENV_FILE"
  fi
  core_flags_env
  chmod 600 "$ENV_FILE"
else
  log "$ENV_FILE exists; keeping current payload (pass --payload to overwrite)"
fi
# The ssh rules this install puts into ufw, for the next reinstall to take off if
# the port moves.
sed -i '/^SSH_PORT=/d;/^SSH_ALLOWLIST=/d' "$ENV_FILE"
echo "SSH_PORT=${SSH_PORT}" >> "$ENV_FILE"
if [[ -n "$SSH_ALLOWLIST" ]]; then echo "SSH_ALLOWLIST=${SSH_ALLOWLIST// /}" >> "$ENV_FILE"; fi

step "Cores (${ENGINES[*]:-none})"
# bootstrap-hysteria.sh sets up the port-hopping redirect from this.
export HYSTERIA_PORT_RANGE="$HY_PORT_RANGE"
install_engines "$ICESLAB_NODE_DIR/apps/node/scripts"
step "Firewall (ufw)"
# Allow SSH FIRST so enabling ufw can't lock us out, then per-protocol ports,
# then flip defaults to deny + enable. Skip with SKIP_FIREWALL=1.
if [[ "${SKIP_FIREWALL:-0}" != "1" ]]; then
  log "ufw: SSH + panel-mTLS:$NODE_PORT + protocol-specific"
  # The cores listen on `::` where the host allows it (agent, 18.4), and ufw
  # drops every IPv6 packet, the allow rules below included, when IPV6=no.
  if grep -Eiq '^IPV6=no' "$UFW_DEFAULT_FILE" 2>/dev/null; then
    warn "ufw has IPV6=no ($UFW_DEFAULT_FILE): the rules below open IPv4 only, and IPv6 clients are dropped."
    warn "Set IPV6=yes there and run 'ufw reload' (re-run this script after) if the node should take IPv6."
  fi
  # SSH FIRST (the lockout-safety rule above), on SSH_PORT (--ssh-port, default
  # 22). Zashchita: when an --ssh-allowlist is given, lock the SSH port to those
  # IP/CIDRs only (mirror of the --panel-ip loop below) instead of world-open.
  # --harden-ufw additionally rate-limits SSH (`ufw limit`) to slow brute-force
  # scanners. The two compose: allowlisted hosts still get rate-limited if both
  # flags are set.
  #
  # SSH_CONNECTION is "client-ip client-port server-ip SERVER-PORT": where this
  # session comes from and the port it arrived on, the only evidence of where
  # sshd really listens, and worth more than the flag: a wrong --ssh-port plus
  # `ufw --force enable` ends the operator's access. Not set on a console or
  # serial install, or once sudo has dropped the environment.
  _SSH_CONN="${SSH_CONNECTION:-}"
  if [[ -z "$_SSH_CONN" ]]; then
    _SSH_CONN="$(find_ssh_connection)"
    [[ -z "$_SSH_CONN" ]] || log "SSH_CONNECTION is not in the environment (sudo?); read it from the ssh session above this process"
  fi
  _CUR_SSH_IP="$(printf '%s' "$_SSH_CONN" | awk '{print $1}')"
  _CUR_SSH_PORT="$(printf '%s' "$_SSH_CONN" | awk '{print $4}')"
  [[ "$_CUR_SSH_PORT" =~ ^[0-9]+$ ]] || _CUR_SSH_PORT=""
  if [[ -n "$SSH_ALLOWLIST" ]]; then
    log "Restricting SSH ${SSH_PORT}/tcp to SSH_ALLOWLIST=$SSH_ALLOWLIST (comma-list)"
    IFS=',' read -ra _SSH_IPS <<< "$SSH_ALLOWLIST"
    for ip in "${_SSH_IPS[@]}"; do
      [[ -z "${ip// /}" ]] && continue
      if [[ "$HARDEN_UFW" == "1" ]]; then
        ufw limit from "${ip// /}" to any port "$SSH_PORT" proto tcp >/dev/null 2>&1 || true
      else
        ufw allow from "${ip// /}" to any port "$SSH_PORT" proto tcp >/dev/null 2>&1 || true
      fi
    done
    unset _SSH_IPS
    # Lockout guard: if we're on an SSH session whose client IP isn't in the
    # allowlist, `ufw --force enable` below would cut THIS connection. Allow it
    # so the operator can't brick their own access; warn so a jump-host IP can
    # be removed later. (A CIDR in the list already covering it just makes this
    # a harmless extra /32 rule.)
    _AL_NOSPACE="${SSH_ALLOWLIST// /}"
    if [[ -n "$_CUR_SSH_IP" && ",${_AL_NOSPACE}," != *",${_CUR_SSH_IP},"* ]]; then
      warn "current SSH IP ${_CUR_SSH_IP} is NOT in --ssh-allowlist; allowing it to"
      warn "avoid locking out this session. Remove later if unintended:"
      warn "  ufw delete allow from ${_CUR_SSH_IP} to any port ${SSH_PORT} proto tcp"
      ufw allow from "${_CUR_SSH_IP}" to any port "$SSH_PORT" proto tcp >/dev/null 2>&1 || true
    fi
    # The port of this session, when it is not SSH_PORT: for this address only,
    # the world-open version below would undo what --ssh-allowlist is for.
    if [[ -n "$_CUR_SSH_PORT" && "$_CUR_SSH_PORT" != "$SSH_PORT" ]]; then
      warn "this session arrived on port ${_CUR_SSH_PORT}, not the ${SSH_PORT} passed as --ssh-port."
      warn "Allowing ${_CUR_SSH_PORT} as well so enabling ufw cannot end this session."
      warn "Check --ssh-port: every other SSH rule and the fail2ban jail use ${SSH_PORT}."
      if [[ -n "$_CUR_SSH_IP" ]]; then
        ufw allow from "${_CUR_SSH_IP}" to any port "$_CUR_SSH_PORT" proto tcp >/dev/null 2>&1 || true
      else
        ufw allow "${_CUR_SSH_PORT}/tcp" >/dev/null 2>&1 || true
      fi
    fi
    # Drop a world-open SSH rule a PREVIOUS install left behind. ufw matches in
    # order and the first match wins, so a `22/tcp ALLOW IN Anywhere` at the top
    # answers every packet and the allowlist rules above, which land after it,
    # restrict nothing; `ufw status` shows them and reads as locked down.
    # do_uninstall leaves it as well (it takes off the agent's port and the
    # protocols'), so --reset does not clear it.
    #
    # After the narrow rules are in place, never before, so SSH has a rule at
    # every moment. And only when we KNOW where this session comes from: without
    # SSH_CONNECTION the guard above allowed nothing, the blanket rule is all that
    # keeps the operator in, and removing it on a guess ends the session.
    if [[ -n "$_CUR_SSH_IP" ]]; then
      ufw --force delete allow "${SSH_PORT}/tcp" >/dev/null 2>&1 || true
      ufw --force delete limit "${SSH_PORT}/tcp" >/dev/null 2>&1 || true
    else
      warn "no SSH_CONNECTION in the environment or in any parent process${SUDO_USER:+ (run through sudo by $SUDO_USER)}, so this session's source is unknown."
      warn "Leaving any world-open ${SSH_PORT}/tcp rule from a previous install in place:"
      warn "removing it could lock you out. --ssh-allowlist does NOT restrict SSH while"
      warn "that rule exists (ufw matches in order). Remove it yourself once you are sure:"
      warn "  ufw status numbered   # find the '${SSH_PORT}/tcp ALLOW IN Anywhere' line"
      warn "  ufw --force delete allow ${SSH_PORT}/tcp"
    fi
  else
    if [[ "$HARDEN_UFW" == "1" ]]; then
      # No allowlist but hardening on: keep the SSH port world-reachable but
      # rate-limit it so password/key brute-force probes get throttled (ufw limit
      # = max 6 connections per 30s per source).
      log "Hardening SSH: rate-limiting ${SSH_PORT}/tcp (ufw limit)"
      ufw limit "${SSH_PORT}/tcp"          >/dev/null 2>&1 || true
    else
      ufw allow "${SSH_PORT}/tcp"          >/dev/null 2>&1 || true
    fi
    # No allowlist, so the port this session arrived on, when it is not
    # SSH_PORT, is opened like the rest: a session on a port no rule covers is
    # cut when ufw comes up.
    if [[ -n "$_CUR_SSH_PORT" && "$_CUR_SSH_PORT" != "$SSH_PORT" ]]; then
      warn "this session arrived on port ${_CUR_SSH_PORT}, not the ${SSH_PORT} passed as --ssh-port;"
      warn "allowing it too so enabling ufw cannot end this session."
      ufw allow "${_CUR_SSH_PORT}/tcp"     >/dev/null 2>&1 || true
    fi
  fi
  # The SSH port the previous install configured, when it was another one: its
  # rules (the forms this block adds, nothing of the operator's) go, unless this
  # very session is on that port.
  if [[ -n "${PREV_SSH_PORT:-}" && "$PREV_SSH_PORT" != "$SSH_PORT" ]]; then
    if [[ "$PREV_SSH_PORT" == "${_CUR_SSH_PORT:-}" ]]; then
      warn "this session is on the previous ssh port ${PREV_SSH_PORT}; its ufw rules stay. Remove them yourself from another session."
    else
      log "SSH port moved ${PREV_SSH_PORT} -> ${SSH_PORT}: removing the ufw rules this installer made for ${PREV_SSH_PORT}/tcp"
      ufw --force delete allow "${PREV_SSH_PORT}/tcp" >/dev/null 2>&1 || true
      ufw --force delete limit "${PREV_SSH_PORT}/tcp" >/dev/null 2>&1 || true
      IFS=',' read -ra _PREV_IPS <<< "${PREV_SSH_ALLOWLIST:-}"
      for ip in "${_PREV_IPS[@]}"; do
        [[ -z "${ip// /}" ]] && continue
        ufw --force delete allow from "${ip// /}" to any port "$PREV_SSH_PORT" proto tcp >/dev/null 2>&1 || true
        ufw --force delete limit from "${ip// /}" to any port "$PREV_SSH_PORT" proto tcp >/dev/null 2>&1 || true
      done
      unset _PREV_IPS
    fi
  elif [[ -z "${PREV_SSH_PORT:-}" && "${EXISTING_INSTALL:-0}" == "1" ]]; then
    warn "the previous install did not record its ssh port. If sshd was on another port than ${SSH_PORT}, its ufw rules stay:"
    warn "  ufw status numbered   # then: ufw delete allow <old-port>/tcp (or limit)"
  fi
  # Restrict mTLS port to the panel's IP if --panel-ip given, otherwise
  # (--panel-ip not set) fall back to world-open with a loud warn.
  # Resolving --panel-url's host into a candidate IP would help, but DNS
  # changes (CF rotations, panel migrations) would silently break the
  # control plane, so we make the operator type it explicitly.
  if [[ -n "$PANEL_IP" ]]; then
    log "Restricting :${NODE_PORT}/tcp to PANEL_IP=$PANEL_IP (use comma-list for multiple)"
    IFS=',' read -ra _PANEL_IPS <<< "$PANEL_IP"
    for ip in "${_PANEL_IPS[@]}"; do
      [[ -z "${ip// /}" ]] && continue
      ufw allow from "${ip// /}" to any port "$NODE_PORT" proto tcp >/dev/null 2>&1 || true
    done
    unset _PANEL_IPS
  else
    warn "no --panel-ip given; mTLS port :${NODE_PORT}/tcp opened to the WORLD."
    warn "mTLS still rejects unknown clients, but you waste CPU on bot handshakes"
    warn "and leak 'this is Iceslab' via the server cert SAN. Pass --panel-ip <ip>"
    warn "next time (panel public IP) to lock it down. You can also fix it now:"
    warn "  ufw delete allow ${NODE_PORT}/tcp; ufw allow from <panel-ip> to any port ${NODE_PORT} proto tcp"
    ufw allow "${NODE_PORT}/tcp"           >/dev/null 2>&1 || true
  fi
  # Every core's ports (AmneziaWG above all: without the FORWARD policy flip
  # below its clients connect and no packet gets through), and those of
  # --protocol where an older command gave one: shadowsocks also wants 443/udp,
  # which its core, xray, does not open.
  for _FW in $PROTOCOL "${ENGINES[@]}"; do
  case "$_FW" in
    hysteria)
      ufw allow 443/udp                  >/dev/null 2>&1 || true
      ufw allow 80/tcp                   >/dev/null 2>&1 || true  # ACME HTTP-01 (one-time)
      ;;
    xray)
      ufw allow 443/tcp                  >/dev/null 2>&1 || true
      ;;
    amneziawg|wireguard)
      # wireguard: the same ports and the same routed policy (upstream WireGuard
      # is a routed VPN too, on wg0). Per upstream amnezia.org docs: pick a port BELOW 9999 (some ISPs
      # block UDP on high ports, and 51820 is the well-known WireGuard
      # default that DPI specifically targets). We pre-open 443 (HTTPS-
      # masquerade) and 1234 (recommended by upstream as an example
      # low-port alternative). Admin can pick either in the panel Profile
      # UI; or open another port manually if they prefer something else.
      # 51820 deliberately NOT opened: operators who really need it can
      # `ufw allow 51820/udp` themselves. Caught live.
      ufw allow 443/udp                  >/dev/null 2>&1 || true
      ufw allow 1234/udp                 >/dev/null 2>&1 || true
      # UFW defaults DEFAULT_FORWARD_POLICY=DROP, but AmneziaWG is a routed
      # VPN: packets enter on awg0 and must FORWARD to the WAN. Without this
      # flip clients reach "Connected" and the handshake completes, but the
      # FORWARD chain silently drops their decrypted traffic. Caught live
      # on a production node.
      if [[ -f "$UFW_DEFAULT_FILE" ]]; then
        sed -i 's/^DEFAULT_FORWARD_POLICY=.*/DEFAULT_FORWARD_POLICY="ACCEPT"/' "$UFW_DEFAULT_FILE"
      fi
      ufw default allow routed           >/dev/null 2>&1 || true
      ;;
    naive)
      ufw allow 443/tcp                  >/dev/null 2>&1 || true
      ufw allow 80/tcp                   >/dev/null 2>&1 || true  # Caddy ACME
      ;;
    shadowsocks)
      # SS2022 listens on TCP+UDP; UDP needed for relay (DNS/QUIC/realtime).
      ufw allow 443/tcp                  >/dev/null 2>&1 || true
      ufw allow 443/udp                  >/dev/null 2>&1 || true
      ;;
    mtproto)
      # mtg Fake-TLS handshake mimics HTTPS; TCP/443 is the canonical port.
      ufw allow 443/tcp                  >/dev/null 2>&1 || true
      ;;
    mtprotoproxy)
      # No rule, on purpose: its port is the one the profile's inbound names,
      # which this script cannot know. The operator opens it (see the help).
      ;;
    mieru)
      # mita supports either TCP or UDP transport per port-binding entry.
      # Allow both; firewall extras can be tightened post-install.
      ufw allow 443/tcp                  >/dev/null 2>&1 || true
      ufw allow 443/udp                  >/dev/null 2>&1 || true
      ;;
  esac
  done
  ufw default deny incoming  >/dev/null
  ufw default allow outgoing >/dev/null
  ufw --force enable         >/dev/null
  log "ufw status: $(ufw status | head -1)"
fi

# ───── Optional: fail2ban ─────
# Zashchita (hardening): fail2ban. Gated on --fail2ban so the base install
# stays lean (fail2ban is intentionally NOT in the apt prereqs line) and an
# install without the flag (FAIL2BAN=0, the default) is byte-identical.
# Installs fail2ban + jails for sshd and the Iceslab agent's Hysteria
# auth-callback rejects (read from journald, unit iceslab-node), raising the
# cost of SSH brute-force and credential-stuffing/auth-probing.
# Emitted as a plain `log` block (NOT step()) so the [n/8] sequence is left
# untouched whether the flag is on or off.
if [[ "$FAIL2BAN" == "1" ]]; then
  log "fail2ban: installing + configuring jails (sshd + hysteria-auth)"
  # Optional hardening: never abort the node install (ERR trap + set -e) just
  # because fail2ban couldn't install. Warn and press on; the agent matters more.
  "${APT_ENV[@]}" apt-get "${APT_OPTS[@]}" install -y fail2ban \
    || warn "fail2ban apt install failed; continuing (fail2ban is optional, the node agent is the priority)"

  # Custom filter for the agent's Hysteria auth-callback rejections.
  # The agent logs JSON to stdout (slog) -> journald. A rejected client
  # produces: {"...","msg":"hysteria auth rejected","addr":"<ip>:<port>"}.
  # fail2ban's systemd backend hands the filter the MESSAGE field (the JSON
  # blob), so failregex matches the addr field and <HOST> captures the IP.
  install -d -m 755 "${FAIL2BAN_DIR}/filter.d"
  cat > "${FAIL2BAN_DIR}/filter.d/iceslab-hysteria.conf" <<'EOF'
[Definition]
# Matches the agent's structured reject line; <HOST> is the offending IP.
# addr is "ip:port"; the optional :port is consumed by (?::\d+)?.
failregex = "msg":"hysteria auth rejected","addr":"<HOST>(?::\d+)?"
journalmatch = _SYSTEMD_UNIT=iceslab-node.service
EOF

  # jail.local override (survives package upgrades; never edit jail.conf).
  # sshd uses the distro-shipped sshd filter; hysteria uses ours. Both read
  # journald (systemd backend) so no log files need to exist (default on
  # minimal Ubuntu 24.04, which has no rsyslog/auth.log).
  install -d -m 755 "${FAIL2BAN_DIR}/jail.d"
  cat > "${FAIL2BAN_DIR}/jail.d/iceslab.local" <<EOF
[DEFAULT]
backend  = systemd
bantime  = 1h
findtime = 10m
maxretry = 5

[sshd]
enabled  = true
port     = ${SSH_PORT}

[iceslab-hysteria]
enabled  = true
filter   = iceslab-hysteria
maxretry = 10
findtime = 10m
bantime  = 1h
EOF

  systemctl enable fail2ban >/dev/null 2>&1 || true
  systemctl restart fail2ban \
    || warn "fail2ban restart failed; node install continues (fail2ban is optional)"
  log "fail2ban active, jails: $(fail2ban-client status 2>/dev/null | awk -F: '/Jail list/{print $2}' | xargs)"
fi

step "systemd unit + start"
UNIT=/etc/systemd/system/iceslab-node.service
log "Installing systemd unit at $UNIT"
cat > "$UNIT" <<EOF
[Unit]
Description=Iceslab node-agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/local/bin/iceslab-node
Restart=always
RestartSec=5
# KillMode is control-group, the default, said out loud: a stop or restart kills
# every process in THIS cgroup, the cores the agent started among them. The
# cascade chain is not one of those: the agent starts it in a transient scope of
# its own (systemd-run --scope, iceslab-chain-*.scope), so restarting or
# upgrading the agent does not cut the cascade, and the new agent adopts it
# (apps/node/internal/chain/survive.go). Not KillMode=process: that would spare
# every core and leave a crashed agent's xray running beside the next one's.
KillMode=control-group
# Heartbeat self-destruct exits with code 42 to signal "panel disowned this
# node, don't restart me." Any other exit (crash, panic, ENV typo, transient
# OOM-kill) goes through Restart=always as before.
RestartPreventExitStatus=42
LimitNOFILE=1048576
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
# /run is needed for ufw's lockfile (/run/ufw.lock); without it the agent's
# firewall.Allow() helper crashes with "Read-only file system" because
# ProtectSystem=strict forbids /run writes by default. /run/xtables.lock
# matters too, iptables uses it from awg-quick PostUp.
# /etc/iptables/ for netfilter-persistent users (rules.v4 rewrites).
# /etc/ufw is where ufw persists user.rules/user6.rules. Without it the agent's
# firewall.AllowFrom() fails with "/etc/ufw/user.rules is not writable" and the
# allow-from-entry rule for a cascade link-in (port 24000+i) is silently
# dropped, so the entry node can't reach the exit and it shows dead in the
# observatory/balancer. Invisible on a single-node install (ports already open).
# Caught live on a production node after fresh install.
# /etc/sing-box: the sing-box adapters write their configs there (tuic,
# anytls, shadowtls, and the xray-family, hy2 and ss engines); it was missing
# from this list while every other core's directory was on it.
ReadWritePaths=-/var/log -/etc/iceslab-node -/etc/hysteria -/etc/xray -/usr/local/etc/xray -/etc/amnezia/amneziawg -/etc/wireguard -/etc/caddy -/etc/mtg -/etc/mtprotoproxy -/etc/mita -/var/lib/mita -/etc/sing-box -/run -/etc/iptables -/etc/ufw
PrivateTmp=true

# Journald log limits; without these a node running for months can balloon
# /var/log/journal toward the disk-fill threshold. Cap roughly at ~50 MB
# total for this unit, age out older entries first.
LogRateLimitIntervalSec=30s
LogRateLimitBurst=10000

[Install]
WantedBy=multi-user.target
EOF

# Cap journald disk use globally to keep small VPS images alive.
JOURNALD_DROPIN=/etc/systemd/journald.conf.d/iceslab-cap.conf
mkdir -p "$(dirname "$JOURNALD_DROPIN")"
if [[ ! -f "$JOURNALD_DROPIN" ]]; then
  log "Capping journald disk use at 200 MB (drop-in $JOURNALD_DROPIN)"
  cat > "$JOURNALD_DROPIN" <<'EOF'
[Journal]
SystemMaxUse=200M
SystemMaxFileSize=20M
MaxRetentionSec=2week
EOF
  systemctl restart systemd-journald
fi

systemctl daemon-reload
systemctl enable iceslab-node.service
systemctl restart iceslab-node.service

# ───── 9b. Hysteria: nothing to start here ─────
# E34, 25.09 on nl-01: this step used to write /etc/hysteria/config.yaml and
# START hysteria on 443/udp before the panel had said anything. The panel did
# not know that port was taken; its first push put an AmneziaWG host on
# 443/udp, awg-quick failed with "Address already in use", and the node sat
# DEGRADED. The config and its certificate (ACME with --hysteria-domain, the
# panel's self-signed pair on an IP, E30a) are the agent's, on its first push;
# --hysteria-domain / --hysteria-email only land in the env (core_flags_env).
# The port-hopping redirect moved to bootstrap-hysteria.sh, which takes
# --hysteria-port-range as HYSTERIA_PORT_RANGE, so a hysteria added to a node
# later from the panel gets it too.
if core_ok hysteria; then
  # ⚠ Old checkout ONLY: its bootstrap-hysteria.sh installs the binary and
  # nothing else, so the unit the agent restarts comes from here. Enabled, not
  # started, and only once a config exists. Delete with legacy_primary_env.
  HY_UNIT=/etc/systemd/system/hysteria.service
  if [[ "$LEGACY_CHECKOUT" == 1 && ! -f "$HY_UNIT" ]]; then
    cat > "$HY_UNIT" <<EOF
[Unit]
Description=Hysteria 2 server (run by iceslab-node)
After=network-online.target iceslab-node.service
Wants=network-online.target
ConditionPathExists=/etc/hysteria/config.yaml

[Service]
Type=simple
ExecStart=/usr/local/bin/hysteria server -c /etc/hysteria/config.yaml
Restart=always
RestartSec=5
LimitNOFILE=1048576
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable hysteria.service >/dev/null 2>&1 || true
    log "Wrote $HY_UNIT (old checkout)"
  fi
  log "hysteria.service waits for its config, which the agent writes on the panel's first push"
fi

step "Wait for node-agent ready"
# Ask systemd directly: the mTLS HTTPS server rejects probes without a
# client cert, so `curl /healthz` always reports "didn't respond" even when
# the agent is healthy.
READY=false
for i in $(seq 1 30); do
  if systemctl is-active --quiet iceslab-node 2>/dev/null; then
    if ! systemctl is-failed --quiet iceslab-node 2>/dev/null; then
      READY=true
      break
    fi
  fi
  sleep 1
done
if $READY; then
  ok "iceslab-node active in ${i}s; panel will poll over mTLS within ~30s"
else
  warn "iceslab-node did NOT reach active state. Check:"
  warn "  systemctl status iceslab-node"
  warn "  journalctl -u iceslab-node -f"
fi

PUBLIC_IP=$(curl -fsSL https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')

# Final per-step duration (last step doesn't get one from the next step() call).
printf '\033[2m       step %d done in %s\033[0m\n' "$STEP_N" "$(elapsed_step)"

printf '\n'
printf '\033[1;32m──────────────────────────────────────────────────────────────\033[0m\n'
printf '\033[1;32m  ✓ Iceslab node-agent is up\033[0m  \033[2m(total %s)\033[0m\n' "$(elapsed_total)"
printf '\033[1;32m──────────────────────────────────────────────────────────────\033[0m\n'
printf '\n'
cores_summary
printf '  Public IP    %s\n' "$PUBLIC_IP"
printf '  mTLS port    %s/tcp  (panel connects here)\n' "$NODE_PORT"
printf '  Env file     %s  (chmod 600)\n' "$ENV_FILE"
printf '\n'
printf '  Next:  panel UI > Nodes tab; status flips to "connected" in a few seconds\n'
printf '\n'
printf '  Logs       journalctl -u iceslab-node -f -o short-iso\n'
printf '  Restart    systemctl restart iceslab-node\n'
printf '  Status     systemctl status  iceslab-node\n'
printf '\n'

# The node is up and reports what it runs; a core that did not go on still
# makes the install's exit code non-zero, for whoever scripts it (E32).
if [[ ${#FAILED_ENGINES[@]} -gt 0 ]]; then
  warn "not every core went on: ${FAILED_ENGINES[*]} (see FAILED above)"
  exit 1
fi
