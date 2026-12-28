# syntax=docker/dockerfile:1.7
# ─────────────────────────────────────────────────────────────────────────────
# Vessel agent sandbox-base image — runs the agent harness, packages/astra, on Node 24.
#
# Build context is the REPOSITORY ROOT (needs packages/astra = the harness, the
# workspace manifests for its lockfile install, and sandbox/ = boot scripts +
# resources). See sandbox/base/Dockerfile.dockerignore.
#   docker build -t vessel/sandbox-base:dev -f sandbox/base/Dockerfile .
#   (run from the repository root)
#
# The harness is v2's in-house one, extended here with the routes the
# workbench uses (docs/plans/2026-12-28-harness-swap.md). It replaced a vendored
# opencode tree that ran from source on Bun; this one is compiled by tsc in the
# agent-build stage below and run by plain Node. The API (Node 20) and the hub
# meet it over HTTP. gVisor + cap-drop + Squid egress allowlist remain the
# isolation wall.
# ─────────────────────────────────────────────────────────────────────────────

# ── agent-build: the harness, from packages/astra ────────────────────────────
#
# The agent is v2's in-house harness (packages/astra): TypeScript compiled by
# tsc, run by plain Node. This stage installs its dependencies from the workspace
# lockfile, builds it, and produces /out — the package with a self-contained
# production node_modules — which the image copies to /opt/vessel-agent.
#
# The other workspace manifests are copied only so `--frozen-lockfile` can match
# the lockfile's importers; nothing of theirs is installed (`--filter`).
#
# NPM_CONFIG_IGNORE_SCRIPTS=false overrides the repo's .npmrc for this stage
# alone: better-sqlite3 fetches its prebuilt binding in an install script, and
# the root package.json allow-lists exactly that one package to run one.
FROM node:24.23.0-bookworm-slim AS agent-build
RUN npm install -g pnpm@10.33.0
WORKDIR /build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/contract/package.json packages/contract/
COPY packages/shared/package.json packages/shared/
COPY packages/astra packages/astra
ENV NPM_CONFIG_IGNORE_SCRIPTS=false NPM_CONFIG_ENGINE_STRICT=false
RUN set -eux; \
    pnpm install --frozen-lockfile --filter "@vessel/astra..."; \
    pnpm --filter @vessel/astra run build; \
    test -f packages/astra/dist/main.js; \
    pnpm --filter @vessel/astra deploy --legacy --prod /out; \
    test -f /out/dist/main.js; \
    cd /out; \
    node -e "const D=require('better-sqlite3'); new D(':memory:').prepare('select 1').get()"; \
    node --input-type=module -e "await import('/out/dist/main.js')"

FROM node:24.23.0-bookworm-slim

# apt hardening for Docker Desktop hash-sum-mismatch (Fastly CDN + pipelining).
#
# `chromium` + a minimal font set are bundled in THIS SAME apt-get install (not a
# separate RUN layer): the distro package pulls its shared-lib Depends
# automatically even under --no-install-recommends, and folding it into the
# existing install avoids a second `apt-get update` (which would re-fetch and
# re-cache the full package index a second time for no reason — the index is
# deleted at the end of this layer and a later layer would have to pay for it
# again). This is the distro chromium, not a downloaded Puppeteer bundle: it
# reuses libs Debian already tracks/patches instead of vendoring a second private
# copy of them, and it is the only headless-render capability page-probe.mjs
# needs — see sandbox/base/page-probe.mjs for how it is driven (raw CDP over a
# hand-rolled WebSocket client; no puppeteer/playwright dependency was added).
# Fonts: `fonts-liberation` (metric-compatible Arial/Times/Courier substitutes —
# covers the vast majority of generated-site body text) + `fonts-dejavu-core`
# (broader Latin/symbol coverage, already a near-universal Debian dependency, so
# it adds little). Deliberately NOT pulling `fonts-noto-color-emoji` (~10MB) or a
# CJK font (much larger still) — those are a real gap (emoji/CJK glyphs render as
# tofu boxes) accepted to keep the image small; revisit if generated sites start
# shipping non-Latin copy.
RUN set -eux; \
    printf 'Acquire::Retries "8";\nAcquire::http::No-Cache "true";\nAcquire::http::Pipeline-Depth "0";\n' \
        > /etc/apt/apt.conf.d/99-vessel-robust; \
    rm -rf /var/lib/apt/lists/*; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ripgrep tar git tini zip unzip jq procps util-linux bubblewrap \
        curl ca-certificates \
        iproute2 net-tools \
        python3 python3-venv \
        chromium fonts-liberation fonts-dejavu-core; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*; \
    command -v chromium || command -v chromium-browser

# Bun — no longer the harness runtime (the harness is plain Node, see the
# agent-build stage). Still installed because the tool check below and the
# install shims name it: a workspace whose scripts call `bun` must find one.
ARG BUN_VERSION=1.3.14
# Assert the image contains the tools its OWN code calls, and fail the build if
# not. This inverts what was here: the source asserted python3 was ABSENT while
# the static-html and python dev-server strategies shell out to `python3`
# (known defect #6), and port-detector.ts parses `ss -ltn` / `netstat
# -ltn` with neither installed. Both failed at RUNTIME, inside a container, as a
# dev server that never came up — the most expensive place to discover a missing
# package.
RUN npm install -g "bun@${BUN_VERSION}" \
 && for t in python3 ss netstat rg git tini zip bun node; do \
      command -v "$t" >/dev/null || { echo "MISSING REQUIRED TOOL: $t" >&2; exit 1; }; \
    done \
 && echo "sandbox image tool check: all present"

# ONE unprivileged user owns everything in the workspace.
#
# There were two: `vessel` (1100) for the agent and `workspace` (2000) for the
# user's shells, with /app root-owned mode 1777 so both could write. That split
# is a trap, not isolation — they share a container, a network namespace and a
# filesystem, so it buys nothing while guaranteeing that root cannot delete an
# agent-owned file (no CAP_DAC_OVERRIDE under CapDrop:ALL) and the agent cannot
# rename over a root-owned one. Every `docker exec` had to guess which identity
# owned the path it was about to touch.
RUN groupadd -g 1100 vessel \
 && useradd  -u 1100 -g 1100 -m -s /bin/bash vessel

# ── The agent harness (packages/astra), built by the agent-build stage above ──
# Plain Node: no Bun, no native compile here. Importing it is the smoke test —
# a missing dependency or a bad build fails the image, not the first turn.
COPY --from=agent-build --chown=vessel:vessel /out /opt/vessel-agent
RUN node --input-type=module -e "await import('/opt/vessel-agent/dist/main.js')"
ENV VESSEL_AGENT_HARNESS_DIR=/opt/vessel-agent

# ── /opt/resources/templates: baked, offline-installable starter templates ────
# Copied + npm-installed BEFORE the skills layer below, so iterating on a skill
# never invalidates this expensive template bake (npm install per template).
COPY sandbox/templates /opt/resources/templates
RUN set -eux; \
    export NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false; \
    baked=0; \
    for TPL in /opt/resources/templates/*/; do \
      TPL="${TPL%/}"; \
      [ -f "$TPL/.vessel-template" ] || continue; \
      [ -f "$TPL/package.json" ] || continue; \
      echo "[bake] $TPL"; cd "$TPL"; \
      if npm install --no-audit --no-fund; then baked=$((baked+1)); echo "[bake] ok"; \
      else echo "[bake] WARN install failed, skipping $TPL" >&2; fi; \
    done; \
    # Hard-fail on the templates a generation CANNOT fall back from: their node_modules is
    # symlinked read-only into /app at staging, so a silently-skipped install would ship a
    # dangling symlink and every generation on that tier would fail its build.
    for REQ in web-blank web-experience; do \
      if [ ! -d "/opt/resources/templates/$REQ/node_modules" ]; then \
        echo "[bake] ERROR: $REQ did not bake" >&2; exit 1; fi; \
    done; \
    echo "[bake] baked $baked template(s)"; \
    chown -R root:root /opt/resources/templates; chmod -R a+rX /opt/resources/templates

# ── /opt/resources/skills: world-readable skill guides (SKILL.md) ─────────────
# A cheap layer AFTER the template bake so editing a skill rebuilds in seconds.
# The ui-ux-design skill is injected into every session via the sealed config's `instructions`.
COPY sandbox/skills /opt/resources/skills
RUN chown -R root:root /opt/resources/skills && chmod -R a+rX /opt/resources/skills

# ── page-probe.mjs: in-container headless-render probe ────────────────────────
# World-readable static resource, same treatment as /opt/resources/skills — it is
# baked code, not per-generation state, so it lives under /opt/resources rather
# than /vessel-agent/bin (which is boot-time supervisor scripts run as root before the
# uid drop). page-probe.mjs always runs AFTER the drop, as `vessel`, invoked
# on-demand by core-services via `docker exec` — see
# src/services/sandbox/visual-verify.ts `buildProbeCommand` for the exact command
# (which hard-codes this same path as PAGE_PROBE_SCRIPT_PATH — keep the two in sync).
COPY sandbox/base/page-probe.mjs /opt/resources/page-probe.mjs
RUN chown root:root /opt/resources/page-probe.mjs && chmod a+rX /opt/resources/page-probe.mjs \
 && sed -i 's/\r$//' /opt/resources/page-probe.mjs \
 && node --check /opt/resources/page-probe.mjs
ENV PAGE_PROBE_PATH=/opt/resources/page-probe.mjs \
    CHROMIUM_PATH=/usr/bin/chromium
# Chromium under gVisor: `--no-sandbox` is required because Chrome's own sandbox
# wants user/PID-namespace + seccomp-bpf privileges it cannot get under gVisor's
# syscall interception (chrome-sandbox itself is setuid-root, which the vessel uid
# cannot use anyway); gVisor already provides the process/kernel isolation Chrome's
# sandbox exists to add, so this is not a real loss of containment. Paired with
# `--disable-dev-shm-usage` because gVisor's /dev/shm is small/absent, and Chrome's
# default shared-memory renderer transport crashes on write past it — page-probe.mjs
# is the one place that constructs Chromium's argv, both flags are hard-coded there.

# The workspace. One owner, one uid, no sharing to arbitrate.
# /app belongs to the user that works in it. NOT root-owned 1777: a sticky
# world-writable directory means an owner can only remove their OWN entries, so
# a mixed-uid tree becomes undeletable by anyone in it.
RUN mkdir -p /app && chown vessel:vessel /app && chmod 0755 /app

# In-container boot scripts.
RUN mkdir -p /vessel-agent/bin
COPY sandbox/base/agent-server.sh     /vessel-agent/bin/agent-server.sh
COPY sandbox/base/entrypoint.sh /vessel-agent/bin/entrypoint.sh
COPY sandbox/base/dev-server.sh       /usr/local/bin/dev-server.sh
RUN chmod 0755 /vessel-agent/bin/agent-server.sh /vessel-agent/bin/entrypoint.sh /usr/local/bin/dev-server.sh \
 && sed -i 's/\r$//' /vessel-agent/bin/*.sh /usr/local/bin/dev-server.sh

# BUILD ISOLATION, enforced by the environment rather than by instructions.
#
# The templates' next.config.mjs reads `distDir: process.env.NEXT_DIST_DIR ||
# '.next'`, and `npm run build:verify` sets it — but that only protects the live
# preview from a model that OBEYS. On web run-4 the model decided on its own to
# "run the build to verify", ran a plain `next build`, and its production chunk
# graph replaced the running dev server's `.next`: every /_next/static request
# 404'd and the preview never recovered, because `next dev` had already loaded
# the old manifests and nothing rewrites them.
#
# Defaulting the variable container-wide inverts the failure. Any build the
# model starts — `next build`, `npx next build`, `npm run build`, `pnpm build` —
# inherits `.next-verify` and writes somewhere harmless. The live preview is the
# one process that overrides it, explicitly, at launch (see
# dev-server.strategy.ts pinDevServerToInternalPort), and the platform's own
# real builds set it explicitly too. Disobedience costs a throwaway directory
# instead of the preview.
# INSTALLING A PACKAGE, enforced the same way.
#
# A workspace's node_modules is a symlink FARM over the starter template's baked
# tree in /opt/resources — root-owned, read-only image layer. That is what lets a
# workspace boot without a multi-minute install, and it is also unwritable:
# `npm install lodash` fails EACCES on its first rename inside a linked package.
#
# For a platform whose users add dependencies by asking for them, that is not a
# corner case. The shims below put the fix on PATH: an install-like command
# materializes the farm into a real tree first (~4.3 s, ~497 MB, once per
# workspace), everything else — `npm run dev` above all — is untouched.
#
# On PATH rather than documented, for the same reason NEXT_DIST_DIR is an ENV: an
# agent that decides on its own to run `npm install` gets the working behaviour
# instead of an error, and no route to an install has to be anticipated.
COPY sandbox/base/vessel-defarm.sh /usr/local/bin/vessel-defarm
COPY sandbox/base/pkg-shim.sh      /opt/vessel-bin/npm
RUN chmod 0755 /usr/local/bin/vessel-defarm /opt/vessel-bin/npm \
 && sed -i 's/\r$//' /usr/local/bin/vessel-defarm /opt/vessel-bin/npm \
 && for t in pnpm yarn bun npx; do ln -sf /opt/vessel-bin/npm "/opt/vessel-bin/$t"; done \
 && chmod 0755 /opt/vessel-bin \
 && /opt/vessel-bin/npm --version >/dev/null \
 && echo "shim resolves the real npm"

ENV PATH=/opt/vessel-bin:$PATH \
    VESSEL_AGENT_PORT=8000 \
    VESSEL_AGENT_WORKDIR=/app \
    NEXT_DIST_DIR=.next-verify
EXPOSE 3000 5000 8000

ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["/vessel-agent/bin/entrypoint.sh"]
