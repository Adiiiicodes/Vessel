# vessel-api — the TypeScript/Fastify half of the backend.
#
# Build from the REPO ROOT, not from apps/api:
#   docker build -t vessel-api:dev -f apps/api/Dockerfile .
# The build needs the workspace root (pnpm-lock.yaml, pnpm-workspace.yaml) and
# packages/shared, so a context of apps/api alone cannot work.
#
# Four stages. The split exists so the runtime image carries neither the
# toolchain nor a single dev dependency: pnpm, esbuild, typescript, vitest and
# eslint all stay behind in the builder.

# ─── base ────────────────────────────────────────────────────────────────────
FROM node:20-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
# corepack ships with node:20 and pins pnpm to the version in package.json's
# packageManager field, so the image cannot drift from what the lockfile expects.
RUN corepack enable
WORKDIR /repo

# ─── deps: every dependency, for building ────────────────────────────────────
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile

# ─── build: bundle to a single file ──────────────────────────────────────────
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
COPY scripts scripts
RUN pnpm --filter @vessel/api build
# Bundle the migration runner too. Shipping it as TypeScript would need a TS
# loader in the runtime image — i.e. a dev dependency in production — and
# `node scripts/migrate.ts` fails with ERR_UNKNOWN_FILE_EXTENSION without one.
# --packages=external keeps node_modules resolution at runtime, matching the API
# bundle. It resolves ../migrations from its own directory, so dist/migrate.js
# finds /app/migrations.
RUN pnpm --filter @vessel/api exec esbuild ../../scripts/migrate.ts \
      --bundle --platform=node --target=node20 --format=esm --packages=external \
      --outfile=dist/migrate.js

# ─── prod-deps: runtime dependencies only ────────────────────────────────────
# esbuild marks the native and awkward-to-bundle packages --external (pg,
# ioredis, bcrypt, dockerode, the AWS SDK, ffmpeg-static…), so they must exist as
# real node_modules at runtime. node-linker=hoisted writes a plain directory
# instead of pnpm's symlink farm, which is what makes it copyable between stages.
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --config.node-linker=hoisted

# ─── runtime ─────────────────────────────────────────────────────────────────
FROM node:20-slim AS runtime
ENV NODE_ENV=production
# tini reaps zombies and forwards signals. This matters here specifically: the
# API shells out (docker exec, ffmpeg) and Fastify's graceful shutdown depends on
# actually receiving SIGTERM, which a bare `node` as PID 1 does not.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Runs as a non-root user. `node` (uid 1000) ships with the image.
WORKDIR /app
COPY --from=prod-deps --chown=node:node /repo/node_modules ./node_modules
COPY --from=build     --chown=node:node /repo/apps/api/dist ./dist
# The migration runner (bundled above to dist/migrate.js) resolves ../migrations
# from its own directory. A container that can start but cannot migrate is not a
# deployable unit, so the SQL ships with it:
#   docker compose exec api node dist/migrate.js
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node apps/api/package.json ./package.json

USER node
# 3000 = API, 3100 = preview proxy. One process serves both (ADR-0004).
EXPOSE 3000 3100

# /health/live is the liveness route (plugins/health.ts) and is on the route
# guard's public allow-list, so it answers without a token.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-3000}/health/live" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--enable-source-maps", "dist/server.js"]
