#!/usr/bin/env bash
# update_checkout of install-iceslab-node.sh: a branch, a tag and a SHA move the
# checkout; a ref the remote does not have stops with an error.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
inst=$here/../install-iceslab-node.sh
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
fail() { echo "fail: $*" >&2; exit 1; }
eval "$(awk '/^update_checkout\(\) \{/,/^}/' "$inst")"
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q -b main "$t/up"; git -C "$t/up" config uploadpack.allowAnySHA1InWant true
echo 1 >"$t/up/f"; git -C "$t/up" add f; git -C "$t/up" commit -qm one
c1=$(git -C "$t/up" rev-parse HEAD)
git clone -q --depth 1 "file://$t/up" "$t/w"
echo 2 >"$t/up/f"; git -C "$t/up" commit -qam two; git -C "$t/up" tag v9.9.9
c2=$(git -C "$t/up" rev-parse HEAD)
echo 3 >"$t/up/f"; git -C "$t/up" commit -qam three
c3=$(git -C "$t/up" rev-parse HEAD)
check() { [[ $(git -C "$t/w" rev-parse HEAD) == "$2" ]] || fail "$1: HEAD is not $2"; }
update_checkout "$t/w" main; check branch "$c3"
update_checkout "$t/w" v9.9.9; check tag "$c2"
update_checkout "$t/w" "$c1"; check sha "$c1"
# a first checkout by a full commit SHA (git clone --branch takes none)
eval "$(awk '/^clone_checkout\(\) \{/,/^}/' "$inst")"
clone_checkout "$t/w2" "file://$t/up" "$c1"; check_at() { [[ $(git -C "$1" rev-parse HEAD) == "$2" ]] || fail "$3: HEAD is not $2"; }
check_at "$t/w2" "$c1" "clone by sha"
clone_checkout "$t/w3" "file://$t/up" v9.9.9; check_at "$t/w3" "$c2" "clone by tag"
rm -rf "$t/w4"; if (clone_checkout "$t/w4" "file://$t/up" 0123456789012345678901234567890123456789) 2>/dev/null; then fail "unknown sha accepted"; fi
# a missing ref must stop, not leave the old checkout (fail exits the subshell)
if (update_checkout "$t/w" no-such-ref) 2>/dev/null; then fail "missing ref accepted"; fi
check missing "$c1"
echo ok
