# vessel-hub — the realtime hub (WebSocket) half of the backend.
#
# Build with a context of apps/hub, NOT the repo root:
#   docker build -t vessel-hub:dev apps/hub
#
# Same reasoning as apps/auth/Dockerfile: the Go module is self-contained
# (`module vessel/apps/hub`, no workspace file, no replace directives), so
# nothing above this directory is reachable from it and a narrower context is a
# faster one. It also means the repo-root .dockerignore is never consulted — the
# one that applies is apps/hub/.dockerignore, next to this file. (The root one
# excludes `apps/hub` outright, which is correct: the API image must not carry
# it.)

# ─── builder ─────────────────────────────────────────────────────────────────
FROM golang:1.27-alpine AS builder
WORKDIR /src

# Dependencies first, in their own layer: go.mod and go.sum change far less
# often than the code, so editing a handler reuses this download. A plain layer
# rather than a --mount=type=cache for the reason apps/auth/Dockerfile records —
# a cache mount's contents are not part of the layer, so CI restores the layer
# with an empty module cache behind it and re-downloads everything anyway.
COPY go.mod go.sum ./
RUN go mod download

COPY . .

# Stamped into main.version, which /health/live reports and `hubd --version`
# prints. Defaulted so a bare `docker build` still works.
ARG VERSION=dev

# CGO_ENABLED=0 is what makes this binary runnable on a bare alpine: the default
# cgo build links glibc's resolver and alpine ships musl, so the container would
# die at exec with "not found" — which names the missing interpreter, not the
# file. -trimpath keeps /src out of panic traces; -s -w drop the symbol table and
# DWARF, of no use in an image with no debugger to read them.
#
# ./cmd/hubd only. cmd/hubctl is the interactive test client (T065) and has no
# business in a service image.
RUN CGO_ENABLED=0 GOOS=linux go build \
      -trimpath \
      -ldflags="-s -w -X main.version=${VERSION}" \
      -o /out/hubd ./cmd/hubd

# ─── runtime ─────────────────────────────────────────────────────────────────
# alpine rather than distroless, for the reason apps/auth/Dockerfile gives (no
# shell means no health probe until the binary can probe itself) and for a
# second reason that is specific to this service: it SHELLS OUT TO `docker`.
# internal/fs/resolve.go runs `docker inspect` to find a workspace container's
# bridge address, internal/fs/exec.go and internal/pty/exec.go run `docker exec`
# for file reads/writes and for terminals (HUB_DOCKER_BIN, default `docker`).
# A base with no package manager could not carry the CLI at all.
FROM alpine:3.20 AS runtime

# ca-certificates for the outbound HTTPS the hub may make; docker-cli for the
# three call sites above. NOT `wget` — busybox already provides the one the
# HEALTHCHECK below uses, and the GNU package would be a second, larger copy.
#
# docker-cli is the client only: ~40 MB and no daemon, no containerd, no
# buildx. It talks to the host daemon over the socket the compose file mounts.
# If the fs and pty backends ever move to github.com/moby/moby/client (already
# an indirect dependency, via testcontainers) this line and the socket's group
# access are all that need to change here.
RUN apk add --no-cache ca-certificates docker-cli

# Non-root, uid 10001 like authd: outside alpine's system range, so no future
# `apk add` can create an account that collides with it, and stable across
# rebuilds.
#
# UNLIKE authd this user gets a REAL HOME, because the docker CLI looks for
# $HOME/.docker/config.json on every invocation. That is insurance, not a fix
# for a known break: `docker version` was measured working in this image with
# HOME emptied, so the CLI tolerates having none. A writable home costs one
# empty directory and removes the whole class of "CLI wrote to /" surprises —
# credential helpers, contexts, the CLI's own update check.
RUN addgroup -g 10001 -S hubd \
 && adduser -u 10001 -S -G hubd -h /home/hubd hubd
ENV HOME=/home/hubd

COPY --from=builder /out/hubd /hubd

USER hubd:hubd

# THE DOCKER SOCKET IS NOT REACHED AT ALL ANY MORE (T115). This image used to
# need a supplementary group — /var/run/docker.sock is root:docker 0660 and the
# GID differs per host — and the compose service granted it with
# `group_add: ["${DOCKER_GID:-999}"]`. There is now no socket in this container
# and no group to join: hubd's `docker inspect` and `docker exec` reach the
# daemon over DOCKER_HOST=tcp://docker-proxy:2375, an allow-listed HTTP proxy in
# front of the socket on an internal network. The docker CLI installed below is
# still the client; only its transport changed.

# 4100 = HUB_PORT's default (internal/config). Documentation only — the service
# publishes no host port; the edge reaches it over the compose network.
EXPOSE 4100

# No tini. hubd DOES fork — `docker exec` per file write, per terminal — but it
# reaps its own children: every one is started through os/exec and waited on by
# the goroutine that started it (internal/fs/exec.go, internal/pty/exec.go), so
# there are no orphans for PID 1 to inherit. The other half of tini's job,
# signals, is already handled: PID 1 ignores SIGTERM only when no handler is
# installed, and cmd/hubd installs one (signal.NotifyContext) — which is what
# makes `docker compose stop` a graceful drain here rather than a 10-second wait
# and a SIGKILL.

# LIVENESS, not readiness. Docker restarts an unhealthy container: probing
# /health/ready would turn a 30-second Postgres restart into a crash loop of a
# service that is working fine — and here it would also drop every open editor
# socket with it. /health/live answers "is the process up" with no datastore
# round trip.
#
# Shell form on purpose: ${HUB_PORT:-4100} has to be expanded at runtime, and
# the exec form does not expand anything.
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=5 \
  CMD wget -qO- "http://127.0.0.1:${HUB_PORT:-4100}/health/live" >/dev/null || exit 1

ENTRYPOINT ["/hubd"]
