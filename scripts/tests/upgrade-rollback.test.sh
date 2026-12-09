#!/usr/bin/env bash
# --upgrade of install-iceslab-node.sh: the restarted agent is trusted only after
# its restore marker (no core that was up listed as down), then ~30 s of an active
# unit, an unchanged NRestarts and an answering port; a failed check puts
# iceslab-node.prev back, and with it the chain's scope is stopped when .prev
# does not know the scope (26.2). systemctl, curl and sleep are stubs; the
# tick counter stands for the seconds.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
inst=$here/../install-iceslab-node.sh
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
fail() { echo "fail: $*" >&2; exit 1; }
for f in node_env_value agent_answers agent_nrestarts restore_marker_cores restore_marker_verdict in_agent_cgroup running_core_engines verify_agent_upgrade stop_chain_scopes rollback_agent_upgrade install_logrotate_dropin upgrade_tail; do
  eval "$(awk -v f="$f" '$0 ~ "^" f "\\(\\) \\{" {p=1} p {print} p && /^}/ {exit}' "$inst")"
done
# agent_nrestarts is a one-liner
eval "$(grep -E '^agent_nrestarts\(\)' "$inst")"
type verify_agent_upgrade >/dev/null || fail "functions not extracted"

NODE_ENV_FILE=$t/env; AGENT_BIN=$t/iceslab-node
CHAIN_CONFIG_PATH=$t/chain/config.json; mkdir -p "$t/chain"
RESTORE_MARKER=$t/restore.json; VERIFY_STAMP=$t/stamp; VERIFY_PREV_OK=""
LOGROTATE_DROPIN=$t/lr/logrotate.service.d/iceslab-node.conf
log() { :; }; ok() { :; }; warn() { echo "warn: $*" >>"$t/out"; }; step() { :; }
# stub state: tick, scenario hooks
tick=0; NR=0; ACTIVE=1; CURL_RC=56; CALLS=$t/calls; : >"$CALLS"
sleep() { tick=$((tick + 1)); on_tick; }
on_tick() { :; }
systemctl() {
  case "$1" in
    is-active) [[ $ACTIVE -eq 1 ]] ;;
    is-failed) return 1 ;;
    list-units) echo "$SCOPES" ;;
    daemon-reload) echo "systemctl daemon-reload" >>"$CALLS" ;;
    show) echo "$NR" ;;
    stop|restart) echo "systemctl $*" >>"$CALLS"; [[ $1 == restart ]] && ACTIVE=1 || true ;;
  esac
}
curl() { echo "$*" >>"$t/curl"; return "$CURL_RC"; }
# pgrep stub: PIDS_<name> (e.g. PIDS_sing_box) / PIDS_chain / PIDS_mtprotoproxy hold the pids it prints
PIDS_chain=""; PIDS_mtprotoproxy=""
pgrep() {
  local pat="${*: -1}" v
  case "$*" in
    *"run -c "*) v=$PIDS_chain ;;
    *mtprotoproxy.py*) v=$PIDS_mtprotoproxy ;;
    *) v=PIDS_${pat//-/_}; v=${!v:-} ;;
  esac
  [[ -n "$v" ]] || return 1
  tr ' ' '\n' <<<"$v"
}
# /proc/<pid>/cgroup, faked: incg puts pids in the agent's cgroup, outcg outside it
PROC_ROOT=$t/proc; AGENT_CGROUP=/system.slice/iceslab-node.service
incg() { local p; for p; do mkdir -p "$PROC_ROOT/$p"; echo "0::$AGENT_CGROUP" >"$PROC_ROOT/$p/cgroup"; done; }
outcg() { local p; for p; do mkdir -p "$PROC_ROOT/$p"; echo "0::/system.slice/mita.service" >"$PROC_ROOT/$p/cgroup"; done; }
CORE_PROCESSES="xray sing-box hysteria mtg caddy-naive mita"
MTPROTOPROXY_SCRIPT_PATH=/opt/mtprotoproxy/mtprotoproxy.py
export UPGRADE_VERIFY_SEC=12 UPGRADE_WATCH_SEC=12 UPGRADE_ROLLBACK_WAIT_SEC=0
SCOPES=""
reset() { rm -rf "$PROC_ROOT"; mkdir -p "$PROC_ROOT"; tick=0; NR=0; ACTIVE=1; CURL_RC=56; on_tick() { :; }; : >"$t/curl"; rm -f "$AGENT_BIN" "$AGENT_BIN.prev" "$RESTORE_MARKER"; VERIFY_PREV_OK=""; VERIFY_PREV_KNOWN=0; VERIFY_PREV_ENGINES=""; VERIFY_CHAIN_BEFORE=0; PIDS_chain=""; PIDS_mtprotoproxy=""; unset PIDS_xray PIDS_sing_box PIDS_hysteria PIDS_mtg PIDS_caddy_naive PIDS_mita; SCOPES=""; : >"$t/stamp"; touch -d '1 minute ago' "$t/stamp"; }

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
# two missed answers (a timeout under load) are not a failure; the third in a row is
reset; on_tick() { if [[ $tick -eq 6 || $tick -eq 7 ]]; then CURL_RC=28; else CURL_RC=56; fi; }
verify_agent_upgrade || fail "two timeouts in a row failed the watch: $UPGRADE_VERIFY_WHY"
reset; on_tick() { if [[ $tick -ge 6 && $tick -le 8 ]]; then CURL_RC=28; else CURL_RC=56; fi; }
if verify_agent_upgrade; then fail "three timeouts in a row were accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *stopped\ answering* ]] || fail "reason: $UPGRADE_VERIFY_WHY"
# misses that do not follow one another never add up
reset; on_tick() { if (( tick % 3 == 0 )); then CURL_RC=28; else CURL_RC=56; fi; }
verify_agent_upgrade || fail "scattered timeouts failed the watch: $UPGRADE_VERIFY_WHY"

# never answers
reset; CURL_RC=7
if verify_agent_upgrade; then fail "an agent that never answered was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *never\ answered* ]] || fail "reason: $UPGRADE_VERIFY_WHY"

# the unit drops out of active
reset; on_tick() { [[ $tick -eq 3 ]] && ACTIVE=0; return 0; }
if verify_agent_upgrade; then fail "an inactive unit was accepted"; fi

# the new agent writes a restore marker (its binary says so): wait for it
marker() { printf '%s' "$1" >"$RESTORE_MARKER.tmp"; mv "$RESTORE_MARKER.tmp" "$RESTORE_MARKER"; }
OKM='{"agentStartedAt":"a","finishedAt":"b","version":"v","cores":[{"name":"xray","ok":true},{"name":"tuic","ok":true}],"chain":{"ok":true,"adopted":true}}'
BADM='{"agentStartedAt":"a","finishedAt":"b","version":"v","cores":[{"name":"xray","ok":true},{"name":"tuic","ok":false,"error":"bind: {\"x\"} in use"}],"chain":{"ok":true,"adopted":true}}'
mk() { reset; echo 'restore.json' >"$AGENT_BIN"; }
# success: the marker lands at second 4, then the watch
mk; on_tick() { [[ $tick -eq 4 ]] && marker "$OKM"; return 0; }
verify_agent_upgrade || fail "marker success refused: $UPGRADE_VERIFY_WHY"
# a marker older than the restart is not the new run's
mk; marker "$OKM"; touch -d '2000-01-01' "$RESTORE_MARKER"
if verify_agent_upgrade; then fail "a stale marker was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *"no restore marker"* ]] || fail "reason: $UPGRADE_VERIFY_WHY"
# no marker at all
mk
if verify_agent_upgrade; then fail "no marker was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *"no restore marker"* ]] || fail "reason: $UPGRADE_VERIFY_WHY"
# a core did not start and the agent before left no marker (the first upgrade
# from an agent older than 26.1): named in a warning, not rolled back
mk; on_tick() { [[ $tick -eq 2 ]] && marker "$BADM"; return 0; }
verify_agent_upgrade || fail "a first upgrade without a marker before was rolled back: $UPGRADE_VERIFY_WHY"
# the previous marker had no core up at all: a core down now is not the upgrade's
mk; VERIFY_PREV_KNOWN=1; on_tick() { [[ $tick -eq 2 ]] && marker "$BADM"; return 0; }
verify_agent_upgrade || fail "a core down before (empty list) rolled it back: $UPGRADE_VERIFY_WHY"
# the same core was already down before the upgrade: not the upgrade's fault
mk; VERIFY_PREV_KNOWN=1; VERIFY_PREV_OK=xray; on_tick() { [[ $tick -eq 2 ]] && marker "$BADM"; return 0; }
verify_agent_upgrade || fail "a core down before the upgrade rolled it back: $UPGRADE_VERIFY_WHY"
# ... and one that was up is
mk; VERIFY_PREV_KNOWN=1; VERIFY_PREV_OK=$'xray\ntuic'; on_tick() { [[ $tick -eq 2 ]] && marker "$BADM"; return 0; }
if verify_agent_upgrade; then fail "a core that was up before was lost and accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *tuic* && $UPGRADE_VERIFY_WHY != *xray* ]] || fail "reason: $UPGRADE_VERIFY_WHY"
# the first upgrade (no previous marker): an engine that ran before the restart
# and has no ok:true core in the marker rolls back; one that did not run is a warning
mk; PIDS_xray="11 12"; incg 11 12; VERIFY_PREV_ENGINES=$(running_core_engines); on_tick() { [[ $tick -eq 2 ]] && marker "$BADM"; return 0; }
verify_agent_upgrade || fail "first upgrade: xray is ok in the marker, refused: $UPGRADE_VERIFY_WHY"
BADX='{"agentStartedAt":"a","cores":[{"name":"vless@xray","ok":false,"error":"x"},{"name":"hysteria2@hysteria","ok":true}],"chain":{"ok":true,"adopted":true}}'
mk; PIDS_xray=11; PIDS_hysteria=13; incg 11 13; VERIFY_PREV_ENGINES=$(running_core_engines); on_tick() { [[ $tick -eq 2 ]] && marker "$BADX"; return 0; }
if verify_agent_upgrade; then fail "first upgrade: a live xray lost in the marker was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *xray* && $UPGRADE_VERIFY_WHY != *hysteria* ]] || fail "reason: $UPGRADE_VERIFY_WHY"
mk; VERIFY_PREV_ENGINES=$'hysteria\nmtproto'; on_tick() { [[ $tick -eq 2 ]] && marker "$BADX"; return 0; }
if verify_agent_upgrade; then fail "first upgrade: an engine absent from the marker was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *mtproto* ]] || fail "reason: $UPGRADE_VERIFY_WHY"
: >"$t/out"; mk; VERIFY_PREV_ENGINES=hysteria; on_tick() { [[ $tick -eq 2 ]] && marker "$BADX"; return 0; }
verify_agent_upgrade || fail "first upgrade: a core of an engine that did not run failed it: $UPGRADE_VERIFY_WHY"
grep -q 'vless@xray' "$t/out" || fail "no warning for a core that did not run before"
# the chain: alive before the restart and chain.ok=false fails, with or without a previous marker
BADC='{"agentStartedAt":"a","cores":[{"name":"vless@xray","ok":true}],"chain":{"ok":false,"adopted":false}}'
mk; VERIFY_CHAIN_BEFORE=1; on_tick() { [[ $tick -eq 2 ]] && marker "$BADC"; return 0; }
if verify_agent_upgrade; then fail "the chain was alive and chain.ok=false was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *chain* ]] || fail "reason: $UPGRADE_VERIFY_WHY"
mk; VERIFY_CHAIN_BEFORE=1; VERIFY_PREV_KNOWN=1; VERIFY_PREV_OK=vless@xray; on_tick() { [[ $tick -eq 2 ]] && marker "$BADC"; return 0; }
if verify_agent_upgrade; then fail "with a previous marker: chain.ok=false was accepted"; fi
mk; on_tick() { [[ $tick -eq 2 ]] && marker "$BADC"; return 0; }
verify_agent_upgrade || fail "there was no chain before and chain.ok=false failed it: $UPGRADE_VERIFY_WHY"
# process names -> the marker's engines; the chain's sing-box is not a core; awg/wg are not looked at
PIDS_xray=1; PIDS_sing_box=2; PIDS_hysteria=3; PIDS_mtg=4; PIDS_caddy_naive=5; PIDS_mita=6; PIDS_mtprotoproxy=7
incg 1 2 3 4 5 6 7 9
[[ $(running_core_engines | sort | tr '\n' ' ') == "hysteria mieru mtproto mtprotoproxy naive singbox xray " ]] || fail "engines: $(running_core_engines | tr '\n' ' ')"
PIDS_chain=2
[[ $(running_core_engines | tr '\n' ' ') != *singbox* ]] || fail "the chain's sing-box counted as a core"
PIDS_sing_box="2 9"
[[ $(running_core_engines | tr '\n' ' ') == *singbox* ]] || fail "a core's sing-box next to the chain's not counted"
PIDS_xray=""; PIDS_sing_box=""; PIDS_hysteria=""; PIDS_mtg=""; PIDS_caddy_naive=""; PIDS_mita=""; PIDS_mtprotoproxy=""; PIDS_chain=""
[[ -z $(running_core_engines) ]] || fail "engines with no process"

# 28.1 item 2: only the cores in the agent's cgroup count. A mita outside it (an old
# unit, a manual run) is not an engine that was running, and the marker listing
# mieru down is a warning, no rollback.
reset; PIDS_mita=60; PIDS_xray=61; outcg 60; incg 61
[[ $(running_core_engines) == xray ]] || fail "a mita outside the agent's cgroup counted: $(running_core_engines | tr '\n' ' ')"
PIDS_mita="60 62"; incg 62
[[ $(running_core_engines | tr '\n' ' ') == "xray mieru " ]] || fail "a mita inside the cgroup next to a foreign one: $(running_core_engines | tr '\n' ' ')"
PIDS_mita=60; PIDS_mtprotoproxy=63; outcg 63
[[ $(running_core_engines) == xray ]] || fail "a foreign mtprotoproxy counted"
incg 63; [[ $(running_core_engines | tr '\n' ' ') == "xray mtprotoproxy " ]] || fail "mtprotoproxy in the cgroup not counted"
PIDS_xray=70; rm -rf "$PROC_ROOT/70"
[[ $(running_core_engines | tr '\n' ' ') == "mtprotoproxy " ]] || fail "a pid with no /proc entry counted"
BADMI='{"agentStartedAt":"a","cores":[{"name":"vless@xray","ok":true},{"name":"mieru@mieru","ok":false,"error":"x"}],"chain":{"ok":true,"adopted":true}}'
mk; PIDS_mita=60; PIDS_xray=61; outcg 60; incg 61; : >"$t/out"; VERIFY_PREV_ENGINES=$(running_core_engines); on_tick() { [[ $tick -eq 2 ]] && marker "$BADMI"; return 0; }
verify_agent_upgrade || fail "a mita outside the agent rolled the upgrade back: $UPGRADE_VERIFY_WHY"
grep -q 'mieru@mieru' "$t/out" || fail "no warning for the foreign mita's core"

# 28.1 item 3: one engine per line, the format upgrade_tail gives; a down core of an
# engine that was running and has another core up is a warning of its own
reset; PIDS_xray=61; PIDS_hysteria=62; incg 61 62
VERIFY_PREV_ENGINES=$(running_core_engines)
[[ $VERIFY_PREV_ENGINES == $'xray\nhysteria' ]] || fail "format: $(printf %q "$VERIFY_PREV_ENGINES")"
TWO='{"agentStartedAt":"a","cores":[{"name":"vless@xray","ok":true},{"name":"ss@xray","ok":false,"error":"x"},{"name":"hy@hysteria","ok":true}],"chain":{"ok":true,"adopted":true}}'
marker "$TWO"; : >"$t/out"
bad=$(restore_marker_verdict "$RESTORE_MARKER" "" 0) || fail "xray up in one core, down in another: rolled back: $bad"
grep -q 'ss@xray did not start (its engine was running before the restart and another core of it is up: not rolled back; check it)' "$t/out" || fail "warning text: $(cat "$t/out")"
! grep -q 'not running before' "$t/out" || fail "the engine WAS running, the warning says it was not"
# the same engines in one line each, but the marker has hysteria down altogether: fails on hysteria only
ONEDOWN='{"agentStartedAt":"a","cores":[{"name":"vless@xray","ok":true},{"name":"hy@hysteria","ok":false}],"chain":{"ok":true,"adopted":true}}'
marker "$ONEDOWN"
if bad=$(restore_marker_verdict "$RESTORE_MARKER" "" 0 2>/dev/null); then fail "hysteria lost in the marker accepted"; fi
[[ $bad == hysteria ]] || fail "verdict names: $bad"

# 28.1 item 1: the chain in the watch. Its pid is taken when the marker is accepted
# (not before the restart), then has to be there, the same, in every second.
chainmk() { mk; VERIFY_CHAIN_BEFORE=1; }
# the chain restarted once before the marker (an old agent's cgroup): not a failure
chainmk; PIDS_chain=100; on_tick() { [[ $tick -eq 1 ]] && PIDS_chain=200; [[ $tick -eq 2 ]] && marker "$OKM"; return 0; }
verify_agent_upgrade || fail "a chain that restarted before the marker failed: $UPGRADE_VERIFY_WHY"
# steady chain
chainmk; PIDS_chain=100; on_tick() { [[ $tick -eq 2 ]] && marker "$OKM"; return 0; }
verify_agent_upgrade || fail "a steady chain failed: $UPGRADE_VERIFY_WHY"
# gone in the watch
chainmk; PIDS_chain=100; on_tick() { [[ $tick -eq 2 ]] && marker "$OKM"; [[ $tick -eq 7 ]] && PIDS_chain=""; return 0; }
if verify_agent_upgrade; then fail "a chain that died in the watch was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == "the cascade chain is gone (pid 100 -> none) 5s into the watch after the restore" ]] || fail "reason: $UPGRADE_VERIFY_WHY"
# restarted in the watch: another pid
chainmk; PIDS_chain=100; on_tick() { [[ $tick -eq 2 ]] && marker "$OKM"; [[ $tick -eq 7 ]] && PIDS_chain=300; return 0; }
if verify_agent_upgrade; then fail "a chain restarted in the watch was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == "the cascade chain was restarted (pid 100 -> 300) 5s into the watch after the restore" ]] || fail "reason: $UPGRADE_VERIFY_WHY"
# no chain process when the marker lands
chainmk; PIDS_chain=""; on_tick() { [[ $tick -eq 2 ]] && marker "$OKM"; return 0; }
if verify_agent_upgrade; then fail "no chain at the marker was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *"cascade chain is gone"* ]] || fail "reason: $UPGRADE_VERIFY_WHY"
# the chain died: a rollback follows (upgrade_tail end to end, below, covers the call); the chain not alive
# before the restart is not looked at, nor is a target without a marker
mk; PIDS_chain=""; on_tick() { [[ $tick -eq 2 ]] && marker "$OKM"; return 0; }
verify_agent_upgrade || fail "no chain before the restart failed the watch: $UPGRADE_VERIFY_WHY"
reset; VERIFY_CHAIN_BEFORE=1; PIDS_chain=""; echo old >"$AGENT_BIN"
verify_agent_upgrade || fail "a target without a marker was checked for the chain: $UPGRADE_VERIFY_WHY"

# the marker lands, then the agent dies in the watch
mk; on_tick() { [[ $tick -eq 2 ]] && marker "$OKM"; [[ $tick -eq 6 ]] && NR=1; return 0; }
if verify_agent_upgrade; then fail "an agent restarted after the marker was accepted"; fi
[[ $UPGRADE_VERIFY_WHY == *NRestarts* ]] || fail "reason: $UPGRADE_VERIFY_WHY"
# the marker's cores, both ways, and a pretty-printed file
marker "$BADM"; [[ $(restore_marker_cores "$RESTORE_MARKER" true) == xray && $(restore_marker_cores "$RESTORE_MARKER" false) == tuic ]] || fail "marker parse"
printf '{\n "cores": [\n  {"name": "a", "ok": false},\n  {"name": "b", "ok": true}\n ]\n}\n' >"$RESTORE_MARKER"
[[ $(restore_marker_cores "$RESTORE_MARKER" false) == a ]] || fail "pretty marker parse"

# an error that ends in a backslash does not eat the next cores (\\ before \")
printf '%s' '{"cores":[{"name":"a@x","ok":false,"error":"path C:\\"},{"name":"b@y","ok":true},{"name":"c@z","ok":false,"error":"q \" and \\\" end\\"}],"chain":{"ok":false,"adopted":false}}' >"$RESTORE_MARKER"
[[ $(restore_marker_cores "$RESTORE_MARKER" true) == b@y ]] || fail "backslash: up cores: $(restore_marker_cores "$RESTORE_MARKER" true)"
[[ $(restore_marker_cores "$RESTORE_MARKER" false | tr '\n' ' ') == "a@x c@z " ]] || fail "backslash: down cores"
[[ $(restore_marker_cores "$RESTORE_MARKER" chain) == false ]] || fail "chain ok"
marker "$OKM"; [[ $(restore_marker_cores "$RESTORE_MARKER" chain) == true ]] || fail "chain ok true"

# the URL comes from the node's env: port, and the host (a wildcard is loopback)
reset; printf 'NODE_PORT=2222\nNODE_HOST=0.0.0.0\n' >"$NODE_ENV_FILE"
agent_answers; grep -q 'https://127.0.0.1:2222/healthz' "$t/curl" || fail "url: $(cat "$t/curl")"
reset; printf 'NODE_PORT=2222\nNODE_HOST=2001:db8::1\n' >"$NODE_ENV_FILE"
agent_answers; grep -q 'https://\[2001:db8::1\]:2222/healthz' "$t/curl" || fail "v6 url: $(cat "$t/curl")"
reset; : >"$NODE_ENV_FILE"
agent_answers; grep -q 'https://127.0.0.1:1337/healthz' "$t/curl" || fail "default url: $(cat "$t/curl")"

# the drop-in of logrotate.service: written once, daemon-reload only on a change
reset; install_logrotate_dropin; grep -qx 'ReadWritePaths=-/etc/iceslab-node/chain' "$LOGROTATE_DROPIN" || fail "no drop-in"
grep -qx '\[Service\]' "$LOGROTATE_DROPIN" || fail "drop-in without [Service]"
[[ $(grep -c daemon-reload "$CALLS") -eq 1 ]] || fail "no daemon-reload after the drop-in"
install_logrotate_dropin; [[ $(grep -c daemon-reload "$CALLS") -eq 1 ]] || fail "daemon-reload on an unchanged drop-in"

# rollback onto an agent that does not know the chain's scope (nor chain.refused:
# no such string in it): the scope stops, chain.pid goes, chain.refused is renamed
# to chain.refused.rolledback (the agent does not read it, the next --upgrade
# would refuse the block that agent accepted)
reset; echo new >"$AGENT_BIN"; echo 'old: os.MkdirTemp iceslab-chain-check-' >"$AGENT_BIN.prev"; : >"$CALLS"
SCOPES='iceslab-chain-1700000000000.scope loaded active running chain'
touch "$t/chain/chain.pid" "$t/chain/chain.refused" "$t/chain/config.json"
rollback_agent_upgrade || fail "rollback to a scope-less agent failed"
grep -q 'systemctl stop iceslab-chain-1700000000000.scope' "$CALLS" || fail "the scope was not stopped: $(cat "$CALLS")"
[[ ! -e "$t/chain/chain.pid" ]] || fail "chain.pid kept"
[[ ! -e "$t/chain/chain.refused" && -e "$t/chain/chain.refused.rolledback" ]] || fail "chain.refused not renamed to chain.refused.rolledback (an agent before 25.1 does not read it)"
[[ -e "$t/chain/config.json" ]] || fail "config.json removed"
# rollback onto an agent that knows the scope (the binary holds its description) and
# chain.refused (the string is in it): both untouched
reset; echo new >"$AGENT_BIN"; echo 'xx --unit=iceslab-chain-xx --description=Iceslab cascade chain (outlives iceslab-node) chain.refused' >"$AGENT_BIN.prev"; : >"$CALLS"
SCOPES='iceslab-chain-1700000000000.scope loaded active running chain'
rm -f "$t/chain/chain.refused.rolledback"; touch "$t/chain/chain.pid" "$t/chain/chain.refused"
rollback_agent_upgrade || fail "rollback to a scope-aware agent failed"
! grep -q 'iceslab-chain' "$CALLS" || fail "a scope-aware rollback stopped the scope"
[[ -e "$t/chain/chain.pid" && -e "$t/chain/chain.refused" ]] || fail "scope-aware rollback removed chain.pid/refused"
[[ ! -e "$t/chain/chain.refused.rolledback" ]] || fail "an agent that knows chain.refused had it renamed"
# an agent that knows the scope but not chain.refused (23.6 .. 25.0): the scope stays, the file moves
reset; echo new >"$AGENT_BIN"; echo 'xx --description=Iceslab cascade chain (outlives iceslab-node)' >"$AGENT_BIN.prev"; : >"$CALLS"
SCOPES='iceslab-chain-1700000000000.scope loaded active running chain'
rm -f "$t/chain/chain.refused.rolledback"; echo block-a >"$t/chain/chain.refused"
rollback_agent_upgrade || fail "rollback to a scope-aware agent without chain.refused failed"
! grep -q 'iceslab-chain' "$CALLS" || fail "the scope was stopped for a scope-aware agent"
[[ ! -e "$t/chain/chain.refused" && $(cat "$t/chain/chain.refused.rolledback") == block-a ]] || fail "chain.refused not renamed for an agent without it"
# a second rollback overwrites the earlier .rolledback; no chain.refused at all is no error
echo block-b >"$t/chain/chain.refused"; echo new >"$AGENT_BIN"
rollback_agent_upgrade || fail "second rollback failed"
[[ $(cat "$t/chain/chain.refused.rolledback") == block-b ]] || fail "chain.refused.rolledback not overwritten"
echo new >"$AGENT_BIN"; rollback_agent_upgrade || fail "rollback with no chain.refused failed"
rm -f "$t/chain/chain.refused.rolledback"

# rollback onto an agent that writes no restore marker: the new agent's marker goes;
# onto one that writes it: stays
reset; echo new >"$AGENT_BIN"; echo old >"$AGENT_BIN.prev"; marker "$OKM"
rollback_agent_upgrade || fail "rollback failed"
[[ ! -e "$RESTORE_MARKER" ]] || fail "the new agent's marker survived a rollback to an agent with none"
reset; echo new >"$AGENT_BIN"; echo 'old /run/iceslab-node/restore.json' >"$AGENT_BIN.prev"; marker "$OKM"
rollback_agent_upgrade || fail "rollback failed"
[[ -e "$RESTORE_MARKER" ]] || fail "a marker-writing agent's marker removed"

# rollback: the previous binary is copied back, .prev stays, the agent restarts
reset; echo new >"$AGENT_BIN"; echo old >"$AGENT_BIN.prev"; : >"$CALLS"
rollback_agent_upgrade || fail "rollback failed"
[[ $(cat "$AGENT_BIN") == old && $(cat "$AGENT_BIN.prev") == old ]] || fail "binary not put back"
grep -q 'systemctl restart' "$CALLS" || fail "agent not restarted"
rm -f "$AGENT_BIN.prev"
if rollback_agent_upgrade; then fail "rollback without a .prev reported success"; fi

# upgrade_tail end to end: a failing check rolls back and stops with an error
reset; echo new >"$AGENT_BIN"; echo old >"$AGENT_BIN.prev"; : >"$t/out"
ENGINES=(); AGENT_VERSION=v9; CHAIN_CONFIG_PATH=/nonexistent
fail() { echo "$*" >"$t/failmsg"; exit 1; }
CURL_RC=7
set +e; (upgrade_tail) >/dev/null 2>&1; rc=$?; set -e
fail() { echo "fail: $*" >&2; exit 1; }
[[ $rc -ne 0 ]] || fail "upgrade_tail succeeded with a dead agent"
[[ $(cat "$t/failmsg") == *"rolled back"* ]] || fail "no rollback message: $(cat "$t/failmsg")"
[[ $(cat "$AGENT_BIN") == old ]] || fail "upgrade_tail left the new binary"

# upgrade_tail end to end, 28.1: the chain was alive before the restart, the new agent
# writes its marker, then the chain dies in the watch: rolled back, the reason names the
# pids; VERIFY_PREV_ENGINES reaches the check one engine per line, in the agent's cgroup only
reset; echo 'new restore.json' >"$AGENT_BIN"; echo old >"$AGENT_BIN.prev"; : >"$t/out"; rm -f "$t/failmsg"
OKXH='{"agentStartedAt":"a","cores":[{"name":"vless@xray","ok":true},{"name":"hy@hysteria","ok":true}],"chain":{"ok":true,"adopted":true}}'
PIDS_chain=100; PIDS_xray=11; PIDS_mita=12; PIDS_hysteria=13; incg 11 13; outcg 12
on_tick() {
  # upgrade_tail makes its own stamp (mktemp) a moment before: a marker written in the same
  # clock tick has the same mtime and is not newer, so it is dated 2 s ahead
  [[ $tick -eq 2 ]] && { marker "$OKXH"; touch -d '+2 seconds' "$RESTORE_MARKER"; }
  [[ $tick -eq 6 ]] && PIDS_chain=""
  [[ $tick -eq 1 ]] && printf '%s' "$VERIFY_PREV_ENGINES" >"$t/prev"
  return 0
}
fail() { echo "$*" >"$t/failmsg"; exit 1; }
set +e; (upgrade_tail) >/dev/null 2>&1; rc=$?; set -e
fail() { echo "fail: $*" >&2; exit 1; }
[[ $rc -ne 0 ]] || fail "upgrade_tail accepted a chain that died in the watch"
[[ $(cat "$t/failmsg") == *"rolled back"* && $(cat "$t/failmsg") == *"the cascade chain is gone (pid 100 -> none)"* ]] || fail "message: $(cat "$t/failmsg")"
[[ $(cat "$AGENT_BIN") == old ]] || fail "the chain's death did not roll the binary back"
[[ $(cat "$t/prev") == $'xray\nhysteria' ]] || fail "VERIFY_PREV_ENGINES from upgrade_tail: $(printf %q "$(cat "$t/prev")")"
echo ok
