#!/usr/bin/env bash
# deploy-backend.sh: backend-only re-deploy.
#
# Pulls latest, applies pending migrations, rebuilds + restarts backend.
# Frontend stays untouched. --no-cache is on by default: costs ~20s extra
# rebuild so what you see is what shipped. Pass --cache to use the Docker
# layer cache when you trust the diff. Last, it waits up to 150 s for the
# backend to be healthy: exit 1 if it is not (nothing is rolled back).
#
# Usage:
#   ./scripts/deploy-backend.sh           # default --no-cache
#   ./scripts/deploy-backend.sh --cache   # use Docker cache (faster)

set -euo pipefail

LIB_PREFIX="deploy-be"
# shellcheck source=_lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/_lib.sh"
trap 'on_err $LINENO' ERR

# This script and its library before step 1 can replace them on disk: see
# reexec_if_updated in _lib.sh (A-272). Absolute, because require_compose_root
# may cd.
DEPLOY_SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
DEPLOY_SELF_SUM="$(deploy_self_sum "$DEPLOY_SELF")"

# ───── Args ─────
NO_CACHE=1
for arg in "$@"; do
    case "$arg" in
        --no-cache|--fresh) NO_CACHE=1 ;;
        --cache)            NO_CACHE=0 ;;
        -h|--help)
            sed -n '2,13p' "$0" | sed 's/^# \?//'
            exit 0
            ;;
        *)
            log_err "unknown arg: $arg"
            exit 2
            ;;
    esac
done

COMPOSE_FILE="docker-compose.prod.yml"
ENV_FILE=".env.production"
require_compose_root

DC=(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE")
STEP_TOTAL=4

# ───── Step 1: sync source to ICESLAB_REF ─────
# Honors ICESLAB_REF (branch or pinned tag), defaults to the current branch.
# See git_sync_to_ref in _lib.sh; it avoids the bare `git pull` detached-HEAD trap.
if [[ "${ICESLAB_DEPLOY_REEXEC:-0}" == 1 ]]; then
    # The previous copy of this script synced and handed over to this one.
    SHA_AFTER=$(git_short_sha)
    # The copy that synced may be from before 25.6 and not export the commit
    # (the first move off such a copy built the image without it, and the panel
    # printed a branch link): take it from the checkout, as deploy.sh does.
    ICESLAB_COMMIT="${ICESLAB_COMMIT:-$(git rev-parse HEAD 2>/dev/null || true)}"
    export ICESLAB_COMMIT
    step 1 "sync source (done before the hand-over: ${SHA_BEFORE:-?} -> ${SHA_AFTER})"
    step_done
else
    step 1 "sync source (ICESLAB_REF=${ICESLAB_REF:-the checked-out branch})"
    git_sync_to_ref
    if [[ "$SHA_BEFORE" == "$SHA_AFTER" ]]; then
        log_info "  ${SYNC_TARGET}: no new commits, re-deploying ${SHA_AFTER}"
    else
        log_info "  ${SYNC_TARGET}: ${SHA_BEFORE} -> ${SHA_AFTER}"
    fi
    step_done
    # The sync may have replaced this script or _lib.sh; bash would go on
    # with the copy it already read (A-272, see deploy.sh).
    reexec_if_updated "$DEPLOY_SELF_SUM" "$DEPLOY_SELF" "$@"
fi

# ───── Step 2: rebuild backend (BEFORE migrate) ─────
# Build first: the migrate one-shot below runs the same iceslab-backend:latest
# image, so its migrations must be the new ones. Migrate-first (against the old
# image) silently skips a freshly-added migration. See deploy.sh for the full
# rationale.
if [[ $NO_CACHE -eq 1 ]]; then
    step 2 "rebuild backend (--no-cache)"
    retry 3 "${DC[@]}" build --no-cache backend
else
    step 2 "rebuild backend (cached)"
    retry 3 "${DC[@]}" build backend
fi
step_done

# ───── Step 3: prisma migrate deploy ─────
step 3 "prisma migrate deploy"
# Same trick as deploy.sh: use `up --abort-on-container-exit` instead of
# `run --rm` so the migrate container reliably joins the project network
# (podman compose backends have a known regression with `run`). Runs the image
# built in step 2 so new migrations are present.
"${DC[@]}" up -d postgres
# Wait for postgres before the one-shot migrate; a cold start otherwise races
# and migrate fails with a confusing "connection refused".
for _i in $(seq 1 30); do
    if "${DC[@]}" exec -T postgres pg_isready -q 2>/dev/null; then break; fi
    if [[ $_i -eq 30 ]]; then log_warn "postgres not ready after 30s; running migrate anyway"; fi
    sleep 1
done
"${DC[@]}" up --abort-on-container-exit --exit-code-from migrate migrate
"${DC[@]}" rm -fsv migrate >/dev/null 2>&1 || true
step_done

# ───── Step 4: restart backend + status ─────
step 4 "restart backend + verify"
"${DC[@]}" up -d --build backend
echo
"${DC[@]}" ps backend
echo
log_info "backend tail (last 40 lines):"
"${DC[@]}" logs --tail=40 backend || true
echo
# See deploy.sh step 6: a printed log tail is not a check, and the last line of
# this script claims the new commit is being served.
if wait_container_healthy "$("${DC[@]}" ps -q backend 2>/dev/null || true)" 150; then
    log_ok "backend is healthy"
else
    log_err "backend did not come up; this deploy is NOT complete"
    log_err "  the tail above is where the reason usually is. Nothing was rolled"
    log_err "  back: the previous image was replaced, so the way out is a fix"
    log_err "  forward, or ICESLAB_REF=<previous tag> ./scripts/ops/deploy-backend.sh"
    exit 1
fi
step_done

echo
log_ok "backend deploy complete in $(elapsed_total), now serving ${SHA_AFTER}"
