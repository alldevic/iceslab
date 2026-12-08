#!/usr/bin/env bash
# --upgrade of install-iceslab-node.sh: the restarted agent is trusted only after
# ~30 s of an active unit, an unchanged NRestarts and an answering port; a failed
# check puts iceslab-node.prev back. systemctl, curl and sleep are stubs; the
# tick counter stands for the seconds.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
inst=$here/../install-iceslab-node.sh
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
fail() { echo "fail: $*" >&2; exit 1; }
for f in node_env_value agent_answers agent_nrestarts verify_agent_upgrade rollback_agent_upgrade upgrade_tail; do
  eval "$(awk -v f="$f" '$0 ~ "^" f "\\(\\) \\{" {p=1} p {print} p && /^}/ {exit}' "$inst")"
done
# agent_nrestarts is a one-liner
eval "$(grep -E '^agent_nrestarts\(\)' "$inst")"
type verify_agent_upgrade >/dev/null || fail "functions not extracted"

NODE_ENV_FILE=$t/env; AGENT_BIN=$t/iceslab-node
log() { :; }; ok() { :; }; warn() { echo "warn: $*" >>"$t/out"; }; step() { :; }
# stub state: tick, scenario hooks
tick=0; NR=0; ACTIVE=1; CURL_RC=56; CALLS=$t/calls; : >"$CALLS"
sleep() { tick=$((tick + 1)); on_tick; }
on_tick() { :; }
systemctl() {
  case "$1" in
    is-active) [[ $ACTIVE -eq 1 ]] ;;
    is-failed) return 1 ;;
    show) echo "$NR" ;;
    stop|restart) echo "systemctl $*" >>"$CALLS"; [[ $1 == restart ]] && ACTIVE=1 || true ;;
  esac
}
curl() { echo "$*" >>"$t/curl"; return "$CURL_RC"; }
pgrep() { return 1; }
export UPGRADE_VERIFY_SEC=12 UPGRADE_ROLLBACK_WAIT_SEC=0
reset() { tick=0; NR=0; ACTIVE=1; CURL_RC=56; on_tick() { :; }; : >"$t/curl"; }

# healthy: active, NRestarts fixed, the port answers (an mTLS refusal, 56)
reset; verify_agent_upgrade || fail "healthy agent refused: $UPGRADE_VERIFY_WHY"

# starts, answers, and dies at second 5: systemd restarts it (NRestarts moves)
reset; on_tick() { [[ $tick -eq 5 ]] && NR=1; return 0; }
if verify_agent_upgrade; then fail "an agent restarted by systemd at 5 s was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *NRestarts* ]] || fail "reason does not name NRestarts: $UPGRADE_VERIFY_WHY"

# answers, then the port goes quiet
reset; on_tick() { [[ $tick -eq 6 ]] && CURL_RC=7; return 0; }
if verify_agent_upgrade; then fail "an agent whose port went dead was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *stopped\ answering* ]] || fail "reason: $UPGRADE_VERIFY_WHY"

# never answers
reset; CURL_RC=7
if verify_agent_upgrade; then fail "an agent that never answered was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *never\ answered* ]] || fail "reason: $UPGRADE_VERIFY_WHY"

# the unit drops out of active
reset; on_tick() { [[ $tick -eq 3 ]] && ACTIVE=0; return 0; }
if verify_agent_upgrade; then fail "an inactive unit was accepted"; fi

# the URL comes from the node's env: port, and the host (a wildcard is loopback)
reset; printf 'NODE_PORT=2222\nNODE_HOST=0.0.0.0\n' >"$NODE_ENV_FILE"
agent_answers; grep -q 'https://127.0.0.1:2222/healthz' "$t/curl" || fail "url: $(cat "$t/curl")"
reset; printf 'NODE_PORT=2222\nNODE_HOST=2001:db8::1\n' >"$NODE_ENV_FILE"
agent_answers; grep -q 'https://\[2001:db8::1\]:2222/healthz' "$t/curl" || fail "v6 url: $(cat "$t/curl")"
reset; : >"$NODE_ENV_FILE"
agent_answers; grep -q 'https://127.0.0.1:1337/healthz' "$t/curl" || fail "default url: $(cat "$t/curl")"

# rollback: the previous binary is copied back, .prev stays, the agent restarts
echo new >"$AGENT_BIN"; echo old >"$AGENT_BIN.prev"; reset; : >"$CALLS"
rollback_agent_upgrade || fail "rollback failed"
[[ $(cat "$AGENT_BIN") == old && $(cat "$AGENT_BIN.prev") == old ]] || fail "binary not put back"
grep -q 'systemctl restart' "$CALLS" || fail "agent not restarted"
rm -f "$AGENT_BIN.prev"
if rollback_agent_upgrade; then fail "rollback without a .prev reported success"; fi

# upgrade_tail end to end: a failing check rolls back and stops with an error
echo new >"$AGENT_BIN"; echo old >"$AGENT_BIN.prev"; reset; : >"$t/out"
ENGINES=(); AGENT_VERSION=v9; CHAIN_CONFIG_PATH=/nonexistent
fail() { echo "$*" >"$t/failmsg"; exit 1; }
CURL_RC=7
set +e; (upgrade_tail) >/dev/null 2>&1; rc=$?; set -e
fail() { echo "fail: $*" >&2; exit 1; }
[[ $rc -ne 0 ]] || fail "upgrade_tail succeeded with a dead agent"
[[ $(cat "$t/failmsg") == *"rolled back"* ]] || fail "no rollback message: $(cat "$t/failmsg")"
[[ $(cat "$AGENT_BIN") == old ]] || fail "upgrade_tail left the new binary"
echo ok
