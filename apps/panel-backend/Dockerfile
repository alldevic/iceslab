# syntax=docker/dockerfile:1.7

# Multi-stage Dockerfile for the Iceslab backend.
# Build context MUST be the monorepo root (so pnpm-workspace.yaml is accessible).
#
#   docker build -f apps/panel-backend/Dockerfile -t iceslab-backend .

# Pinned to a minor (not the floating `22-alpine` major tag). On 2026-06-11 the
# major tag drifted from an earlier 22.x to 22.22, whose stricter type-stripped
# .ts resolution crash-looped the backend on rebuild (ERR_MODULE_NOT_FOUND on
# the shared package). Minor-pinning still pulls 22.22.x security patches but
# never silently jumps a minor again. Digest-pinning (@sha256) is the
# production-grade follow-up (I4b) once we wire Renovate.
#
# ⚠ ONE PLACE, TWO READERS: `.nvmrc` at the repo root holds the version, CI
# passes it in as this build arg, and the default below is the same string so a
# plain `docker build` still works. Changing it here alone is how the workflow
# and the image came to run different runtimes once already.
ARG NODE_VERSION=22.22-alpine

# ───── Cores stage ─────
# The core artifacts the panel hands its nodes (modules/cores): every file of
# every release in the version manifest, downloaded and checked against the
# manifest's sha256, a mismatch stopping the build. Its own stage, with only the
# manifest and the fetch script copied in, so the layer is rebuilt when the
# manifest moves and not on every edit of the panel (the downloads are ~hundreds
# of MB). The manifest is read as TypeScript by plain node (type stripping).
#
# CORE_ARCHES: which architectures the image carries. armv7 is left out on
# purpose, the node installer only supports amd64 and arm64; add it with
#   --build-arg CORE_ARCHES="amd64 arm64 armv7"
# A node of an architecture the image lacks gets a 404 naming this argument.
FROM node:${NODE_VERSION} AS cores
ARG CORE_ARCHES="amd64 arm64"
WORKDIR /fetch
COPY packages/shared/src/core-versions.ts ./core-versions.ts
COPY apps/panel-backend/scripts/fetch-cores.mjs ./fetch-cores.mjs
RUN node fetch-cores.mjs ./core-versions.ts /cores "$CORE_ARCHES"

# The sing-box the PANEL runs (SINGBOX_BIN: compiles the `.srs` rule-sets it
# serves to clients, checks a sing-box template), taken out of the archive just
# verified above: the pinned release, of the architecture this image is built
# for. No second download and no second pin. A build for an architecture not in
# CORE_ARCHES stops here: the image must carry its own sing-box. The binary is
# cgo, linked against glibc (libc.so.6, libdl, libpthread), so the runtime stage
# adds gcompat, the shim that lets it run on alpine's musl; without it
# `sing-box version` is "not found" (exit 127). The check is check_singbox in
# .github/scripts/image-checks.sh.
ARG TARGETARCH
RUN set -eu; \
    case "${TARGETARCH:-$(uname -m)}" in \
      amd64|x86_64) arch=amd64 ;; \
      arm64|aarch64) arch=arm64 ;; \
      arm|armv7l) arch=armv7 ;; \
      *) echo "no sing-box for architecture ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
    esac; \
    stored=$(A="$arch" node --input-type=module -e 'const m = await import("/fetch/core-versions.ts"); const v = m.CORE_VERSIONS.singbox.pinned; const x = m.coreArtifacts([process.env.A]).find((a) => a.component === "singbox" && a.version === v); if (!x) process.exit(1); console.log(x.stored)') \
      || { echo "the manifest has no sing-box $arch release: add $arch to CORE_ARCHES" >&2; exit 1; }; \
    test -f "/cores/$stored" || { echo "/cores/$stored is not there: add $arch to CORE_ARCHES" >&2; exit 1; }; \
    mkdir -p /singbox-x /singbox; \
    tar -xzf "/cores/$stored" -C /singbox-x; \
    bin=$(find /singbox-x -type f -name sing-box | head -n 1); \
    test -n "$bin"; \
    install -m 0755 "$bin" /singbox/sing-box

# ───── Build stage ─────
FROM node:${NODE_VERSION} AS builder
# NODE_OPTIONS caps the V8 heap during build, without it pnpm + tsc can climb
# past 2 GB on a fresh install and OOM-kill the container on small VPS (CX22-class).
# 1536 MB leaves headroom for native module compilers (sharp, esbuild, prisma).
# NPM_CONFIG_FETCH_RETRIES retries silently on flaky networks instead of hanging
# forever waiting for a TCP read. Three retries with exponential backoff covers
# 95% of transient registry / mirror failures.
ENV CI=true \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    NODE_OPTIONS=--max-old-space-size=1536 \
    NPM_CONFIG_FETCH_RETRIES=5 \
    NPM_CONFIG_FETCH_RETRY_MINTIMEOUT=20000 \
    NPM_CONFIG_FETCH_RETRY_MAXTIMEOUT=120000 \
    NPM_CONFIG_FETCH_TIMEOUT=300000 \
    CHECKPOINT_DISABLE=1 \
    PRISMA_HIDE_UPDATE_MESSAGE=1
RUN corepack enable
WORKDIR /repo

# Copy manifests first so dependency installation is cacheable.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/panel-backend/package.json apps/panel-backend/
COPY packages/shared/package.json packages/shared/

# Install dev+prod deps for the backend filter (incl. workspace transitives).
# --prefer-offline uses cached packages when available (faster reruns).
# --store-dir: pnpm 10 keeps its store in ~/.local/share/pnpm/store, so
# without it the cache mount at /root/.pnpm-store stays empty and every
# build downloads every package.
RUN --mount=type=cache,id=pnpm,target=/root/.pnpm-store \
    pnpm install --frozen-lockfile --store-dir /root/.pnpm-store --prefer-offline --filter "@iceslab/panel-backend..."

# Now bring in source.
COPY apps/panel-backend apps/panel-backend
COPY packages/shared packages/shared

# Generate Prisma client + compile TS to dist/.
WORKDIR /repo/apps/panel-backend
# Retry prisma generate: it pulls the query engine / does network checks and
# a flaky network can ECONNRESET mid-fetch. Five attempts with a short
# backoff turns a transient blip into a non-event instead of a failed deploy.
# CHECKPOINT_DISABLE (set above) already removes the spurious update-check call.
RUN for i in 1 2 3 4 5; do \
      pnpm exec prisma generate && exit 0; \
      echo "prisma generate attempt $i failed; retrying in 5s"; \
      sleep 5; \
    done; \
    echo "prisma generate failed after 5 attempts" >&2; exit 1
RUN pnpm exec tsc

# Milestone 20.3: the one-off move from the old fork (scripts/ops/migrate-from-fork.sh).
# The image has no tsx and loses scripts/ below, so the TypeScript of the move is
# compiled here, beside dist/, with the few data files it reads (the old fork's
# schema, journal and seed lists). Run as `node dist-fork-migration/scripts/
# fork-migration/cli.js` from /app/apps/panel-backend.
RUN pnpm exec tsc -p tsconfig.fork-migration.json \
    && find scripts/fork-migration -maxdepth 1 -type f ! -name '*.ts' \
         -exec cp {} dist-fork-migration/scripts/fork-migration/ \;

# Compile the @iceslab/shared workspace package in-place (emit .js siblings
# next to the .ts in its src/). Its package.json points the package entry at
# `src/index.ts` so dev tooling (tsx / vitest / vite) reads TS source directly.
# Production, however, runs plain `node dist/index.js`, and since Node 22.22 a
# .ts entry's `export * from './transport.js'` no longer falls back to
# transport.ts (ERR_MODULE_NOT_FOUND), node:22-alpine floated into that
# behaviour and crash-looped the backend on the first rebuild. Emitting the
# compiled .js siblings makes the source entry resolve under plain node without
# touching package.json (so dev/test/frontend stay on TS source, they never
# see these .js, which exist only inside this image). cwd here is
# /repo/apps/panel-backend; use absolute paths to dodge cwd ambiguity.
RUN pnpm exec tsc -p /repo/packages/shared/tsconfig.json \
      --outDir /repo/packages/shared/src --declaration false

# Strip dev deps so only production node_modules remain.
# --store-dir points pnpm at the cache mount (see the first install above).
WORKDIR /repo
RUN --mount=type=cache,id=pnpm,target=/root/.pnpm-store \
    pnpm install --frozen-lockfile --store-dir /root/.pnpm-store --prod --prefer-offline --filter "@iceslab/panel-backend..."

# Strip the sources too. The runtime stage copies /repo wholesale, so whatever
# survives this line is what an operator ends up hosting on their VPS: the
# sources and tests of apps/panel-backend, its tooling configs and a copy of
# this Dockerfile. None of it is reachable from `node dist/index.js` (tsc
# emitted every one of those files into dist/) and none of it is secret. The
# removal sits in the builder, before `COPY --from=builder`, so the runtime
# layers shrink; deleting after the COPY would not.
#
# What must NOT go:
#   * packages/shared/src - its package entry IS src/index.ts, and the builder
#     emits the .js siblings next to the .ts precisely so plain node resolves
#     them. recipes.snapshot.json lives there too and is read at runtime.
#   * packages/shared/recipe.schema.json - read at runtime by the recipes
#     module (recipeJsonSchemaPath).
#   * apps/panel-backend/package.json - read by the system module (version).
#   * prisma/ and prisma.config.ts - `docker compose run --rm migrate` runs
#     `pnpm exec prisma migrate deploy` out of this same image and reads both.
#   * the workspace manifests at /repo - that same pnpm invocation needs them.
#
# scripts/ goes whole: reset-admin.ts needs tsx, a dev dependency that the
# prod install above has already removed, so it never ran from the image.
# The checks that this list stays right (and stays short of the runtime's
# own files) run against the built image: .github/scripts/image-checks.sh.
RUN rm -rf \
      /repo/apps/panel-backend/src \
      /repo/apps/panel-backend/tests \
      /repo/apps/panel-backend/scripts \
      /repo/apps/panel-backend/vitest.config.ts \
      /repo/apps/panel-backend/tsconfig.json \
      /repo/apps/panel-backend/tsconfig.scripts.json \
      /repo/apps/panel-backend/tsconfig.fork-migration.json \
      /repo/apps/panel-backend/eslint.config.js \
      /repo/apps/panel-backend/Dockerfile \
      /repo/apps/panel-backend/README.md \
      /repo/packages/shared/tsconfig.json \
      /repo/packages/shared/testdata \
      /repo/packages/shared/README.md

# ───── Runtime stage ─────
FROM node:${NODE_VERSION} AS runtime
# gcompat: the glibc shim for the glibc-linked sing-box below (see the cores stage).
RUN apk add --no-cache gcompat
# NODE_OPTIONS heap cap: without it, Node's auto-sizing on small-RAM containers
# (2 GB VPS) settles around a 60 MB heap, which sits at 95%+ pressure under
# normal load. GC runs every second, CPU bursts repeatedly, dashboard shows
# "panel process 96%". 512 MB is enough headroom for the panel's working set
# (Prisma client, BullMQ queues, request context) without crowding Postgres
# and Redis sharing the same 2 GB.
ENV NODE_ENV=production \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    NODE_OPTIONS=--max-old-space-size=512
RUN corepack enable
# Pre-fetch pnpm so the migrate one-shot doesn't trigger an interactive
# Corepack download prompt at runtime (was hanging `pnpm exec prisma migrate
# deploy` until killed). The version comes from package.json's
# `packageManager` field.
RUN corepack prepare pnpm@10.33.2 --activate
WORKDIR /app

# Copy the trimmed workspace from the builder.
COPY --from=builder /repo /app
# The core artifacts, read-only for the `node` user (root-owned, 0644/0755) and
# served as they are. Placed after the workspace copy so a manifest change does
# not invalidate the (larger) layer above.
COPY --from=cores /cores /app/cores
# The sing-box of the panel itself (see the cores stage), root-owned and not
# writable by `node`. SINGBOX_BIN is what the panel reads.
COPY --from=cores /singbox/sing-box /usr/local/bin/sing-box
ENV SINGBOX_BIN=/usr/local/bin/sing-box

WORKDIR /app/apps/panel-backend

# The commit this image is built from (40 hex), for the install command the
# panel prints for a node: the installer of THIS commit, not of a branch that
# moves. Passed by deploy.sh / the installer / CI; empty (a plain `docker build`)
# keeps the branch the command used before. Last before USER, so a new commit
# invalidates only this layer.
ARG ICESLAB_COMMIT=""
ENV ICESLAB_COMMIT=${ICESLAB_COMMIT}

# I5: run the long-lived backend as the unprivileged `node` user (uid 1000,
# ships with the image). Safe without extra setup: the app writes nothing to
# disk at runtime (logs to stdout, state in Postgres/Redis), reads only
# world-readable files copied in above, and binds an unprivileged port (3000).
# The `migrate` one-shot overrides back to root in compose (it shells out to
# pnpm/corepack). If a future feature needs to write to disk, mount a writable
# volume owned by uid 1000 rather than reverting to root.
USER node
EXPOSE 3000

# Healthcheck hits /health which pings Postgres + Redis.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>r.ok?process.exit(0):process.exit(1)).catch(()=>process.exit(1))"

# A-019: V8's linear-time regexp engine, for the user-supplied patterns the
# panel matches (the `l` flag needs it). The app turns it on itself at start
# and refuses to start without it; the flag here is the second guard and the
# visible trace of it in the image.
CMD ["node", "--enable-experimental-regexp-engine", "dist/index.js"]
