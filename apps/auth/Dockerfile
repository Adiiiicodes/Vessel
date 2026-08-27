# vessel-auth — the Go half of the backend (authentication).
#
# Build with a context of apps/auth, NOT the repo root:
#   docker build -t vessel-auth:dev apps/auth
#
# That is the opposite of apps/api, whose context must be the repo root because
# it needs pnpm-workspace.yaml and packages/shared. The Go module is
# self-contained — `module vessel/apps/auth`, no workspace, no replace
# directives — so nothing above this directory is reachable from it, and a
# narrower context is a faster one: ~200 KB here against the repo's hundreds of
# megabytes. It also means the repo-root .dockerignore does not apply; the one
# that does is apps/auth/.dockerignore, next to this file.

# ─── builder ─────────────────────────────────────────────────────────────────
FROM golang:1.27-alpine AS builder
WORKDIR /src

# Dependencies first, in their own layer: go.mod and go.sum change far less
# often than the code, so editing a handler reuses this download.
#
# Deliberately NOT a --mount=type=cache like apps/api's pnpm store. A cache
# mount's contents are not part of the layer, so CI restores this layer from the
# GitHub Actions cache with an EMPTY module cache behind it and the build step
# below silently re-downloads everything anyway. A plain layer caches correctly
# in both places.
COPY go.mod go.sum ./
RUN go mod download

COPY . .

# Stamped into the binary's main.version, which /health/live reports and
# `authd --version` prints. Defaults so a bare `docker build` still works.
ARG VERSION=dev

# CGO_ENABLED=0 is what makes this binary runnable on a bare alpine at all: the
# default cgo build links glibc's resolver and alpine ships musl, so the
# container would die at exec with "not found" — the least informative error in
# Linux, because it names the missing interpreter, not the file.
#
# -trimpath keeps /src out of panic traces. -s -w drop the symbol table and
# DWARF: about a third of the binary, and of no use in an image with no debugger
# in it to read them.
RUN CGO_ENABLED=0 GOOS=linux go build \
      -trimpath \
      -ldflags="-s -w -X main.version=${VERSION}" \
      -o /out/authd ./cmd/authd

# ─── runtime ─────────────────────────────────────────────────────────────────
# alpine, not gcr.io/distroless/static-debian12:nonroot — which is smaller and
# would otherwise be the better base.
#
# Distroless has no shell and no wget, so the only health probe it can run is
# one the binary implements itself (`authd --healthcheck`), and cmd/authd
# belongs to another task. A container whose health is UNKNOWN costs more than
# the few MB of base image: `depends_on: {condition: service_healthy}` has
# nothing to wait on, and Caddy would route to a service that has not finished
# starting. Revisit when the binary can probe itself.
FROM alpine:3.20 AS runtime

# ca-certificates only. busybox already provides the wget the HEALTHCHECK below
# uses, so `apk add wget` would pull in a second, larger GNU copy of a tool that
# is already here.
RUN apk add --no-cache ca-certificates

# Non-root, like the API image. Explicit uid 10001 rather than adduser's next
# free number: it is outside alpine's system range, so no future `apk add` can
# create an account that collides with it, and it stays stable across rebuilds
# — which matters the moment a volume is mounted and file ownership has to line
# up.
RUN addgroup -g 10001 -S authd \
 && adduser -u 10001 -S -G authd -H -h /nonexistent authd

COPY --from=builder /out/authd /authd

USER authd:authd

# 4000 = AUTH_PORT's default (internal/config). Documentation only — the service
# publishes no host port; the edge reaches it over the compose network.
EXPOSE 4000

# No tini, unlike apps/api. That image needs it because the API shells out to
# docker and ffmpeg, so it fathers processes that must be reaped, and its
# comment says so. authd forks nothing. The other half of tini's job — signals
# — is already handled: PID 1 ignores SIGTERM only when no handler is
# installed, and cmd/authd installs one (signal.NotifyContext), which is what
# makes `docker compose stop` a graceful shutdown here rather than a 10-second
# wait and a SIGKILL.

# LIVENESS, not readiness, and the distinction is load-bearing. Docker restarts
# an unhealthy container: probing /health/ready would turn a 30-second Postgres
# restart into a crash loop of a service that was working fine. /health/live
# answers "is the process up" with no datastore round trip; /health/ready
# answers "can it serve", which is a question for whatever is deciding where to
# send traffic, not for the supervisor deciding whether to kill it.
#
# Shell form on purpose: ${AUTH_PORT:-4000} has to be expanded at runtime, and
# the exec form does not expand anything.
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=5 \
  CMD wget -qO- "http://127.0.0.1:${AUTH_PORT:-4000}/health/live" >/dev/null || exit 1

ENTRYPOINT ["/authd"]
