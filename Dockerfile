# syntax=docker/dockerfile:1.7-labs
# Production multi-arch container image for @qooqi/cli (Qooqi headless server + web UI).
# Build context is the repository root:
#   docker build -t qooqi-server:local .
# Optional: disable bundled cloudflared with --build-arg INSTALL_CLOUDFLARED=false

FROM --platform=$BUILDPLATFORM oven/bun:1.4.5-slim AS bun

# ---------------------------------------------------------------------------
# Stage 1: Compile @qooqi/contracts, @qooqi/shared, @qooqi/web, and @qooqi/cli
# Runs natively on $BUILDPLATFORM so Vite + tsdown avoid QEMU overhead.
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:24-slim AS builder
WORKDIR /repo

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx

ENV CI=true \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    NODE_OPTIONS=--max-old-space-size=4096

# Copy workspace manifests first so dependency installation caches independently
# of source edits. --frozen-lockfile requires every workspace manifest in bun.lock.
COPY package.json bun.lock bunfig.toml turbo.json tsconfig.base.json ./
COPY patches patches
COPY --parents apps/*/package.json packages/*/package.json scripts/package.json ./

RUN bun install --frozen-lockfile --ignore-scripts \
    --filter @qooqi/contracts \
    --filter @qooqi/shared \
    --filter @qooqi/profile-ui \
    --filter @qooqi/web \
    --filter @qooqi/cli \
    --filter @qooqi/scripts

# Copy only the source trees and assets needed to build the server + static web UI.
COPY packages/contracts packages/contracts
COPY packages/shared packages/shared
COPY packages/profile-ui packages/profile-ui
COPY apps/web apps/web
COPY apps/server apps/server
COPY scripts/bun-lockfile.ts scripts/bun-lockfile.ts
COPY scripts/lib scripts/lib
COPY assets/dev assets/dev
COPY assets/prod assets/prod

# Build contracts, static web bundle, server bundle (+ dist/client), and stage
# the clean production @qooqi/cli package (with production icons & resolved deps).
RUN bun run --cwd packages/contracts build \
    && bun run --cwd apps/web build \
    && bun run --cwd apps/server build \
    && node apps/server/scripts/cli.ts pack --out /tmp/qooqi-pack \
    && mkdir -p /staged \
    && tar -xzf /tmp/qooqi-pack/qooqi-server-*.tar.gz -C /staged \
    && rm -rf /tmp/qooqi-pack

# ---------------------------------------------------------------------------
# Stage 2: Install target-arch production dependencies (including native node-pty)
# Build tools stay strictly inside this intermediate stage.
# ---------------------------------------------------------------------------
FROM node:24-slim AS prod-deps
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /staged/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund --no-package-lock \
    && node --input-type=module -e "import 'node-pty'"

# ---------------------------------------------------------------------------
# Stage 3: Minimal hardened Node 24 runtime image (zero Electron/Xvfb bloat)
# ---------------------------------------------------------------------------
FROM node:24-slim AS runtime

ARG TARGETARCH
ARG INSTALL_CLOUDFLARED=true
# Keep pinned version and SHA-256 digests synchronized with packages/shared/src/cloudflared.ts
ARG CLOUDFLARED_VERSION=2026.10.3
ARG CLOUDFLARED_SHA256_AMD64=053b80b0a23031a038fdbf3c073f59f82b8f1f152aa67971d7383ffafc0dbab0
ARG CLOUDFLARED_SHA256_ARM64=89297ebfb9e8c99c0dc013a1140601453cf3798d8306c5591651f4a3f5210be8

LABEL org.opencontainers.image.title="Qooqi Server" \
      org.opencontainers.image.description="Multi-provider coding-agent workspace server (@qooqi/cli)" \
      org.opencontainers.image.source="https://github.com/smolboon/qooqi" \
      org.opencontainers.image.licenses="MIT"

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        tini \
        ca-certificates \
        git \
        curl \
    && rm -rf /var/lib/apt/lists/*

RUN if [ "${INSTALL_CLOUDFLARED}" = "true" ]; then \
      case "${TARGETARCH}" in \
        amd64) cf_arch="amd64"; cf_sha="${CLOUDFLARED_SHA256_AMD64}" ;; \
        arm64) cf_arch="arm64"; cf_sha="${CLOUDFLARED_SHA256_ARM64}" ;; \
        *) echo "Unsupported TARGETARCH for cloudflared: ${TARGETARCH}" >&2; exit 1 ;; \
      esac; \
      curl --fail --silent --show-error --location --retry 3 \
        "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${cf_arch}" \
        --output /usr/local/bin/cloudflared; \
      if [ -n "${cf_sha}" ]; then \
        printf '%s  /usr/local/bin/cloudflared\n' "${cf_sha}" | sha256sum -c -; \
      fi; \
      chmod 0755 /usr/local/bin/cloudflared; \
    fi

RUN groupadd --gid 10001 --system qooqi \
    && useradd --uid 10001 --gid 10001 --system --create-home --home-dir /home/qooqi --shell /bin/sh qooqi \
    && mkdir -p /app /data \
    && chmod 0700 /data \
    && chown -R 10001:10001 /app /data /home/qooqi

WORKDIR /app

COPY --from=builder --chown=10001:10001 /staged/package.json ./package.json
COPY --from=builder --chown=10001:10001 /staged/dist ./dist
COPY --from=prod-deps --chown=10001:10001 /app/node_modules ./node_modules

RUN ln -sf /app/dist/index.mjs /usr/local/bin/qooqi \
    && ln -sf /app/dist/compactDatabase.mjs /usr/local/bin/qooqi-compact-database \
    && ln -sf /app/dist/restoreMigrationBackup.mjs /usr/local/bin/qooqi-restore-migration-backup

ENV NODE_ENV=production \
    QOOQI_HOME=/data \
    QOOQI_PORT=3773 \
    QOOQI_NO_BROWSER=true \
    QOOQI_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=false

VOLUME ["/data"]
EXPOSE 3773

USER qooqi

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl --fail --silent --show-error --max-time 4 "http://127.0.0.1:${QOOQI_PORT:-3773}/health" > /dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/dist/index.mjs", "--no-browser"]
