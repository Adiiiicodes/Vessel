#!/bin/sh
set -eu

SQUID_IP="${SQUID_IP:-172.31.0.2}"
HOST_BRIDGE_IP="${HOST_BRIDGE_IP:-172.31.0.1}"
# The API container's address on the sandbox network. No default: compose does
# not pin it, so it has to be passed by whoever runs this (see the rule below).
API_SANDBOX_IP="${API_SANDBOX_IP:-}"

# Install iptables if the base image doesn't have it
if ! command -v iptables >/dev/null 2>&1; then
    apk add --no-cache iptables >/dev/null 2>&1
fi

# Retry until the sandbox bridge interface appears. Docker creates the bridge
# immediately when the external network is present, but give it up to 60s.
BRIDGE=""
i=0
while [ $i -lt 30 ]; do
    BRIDGE=$(ip -o addr show 2>/dev/null | grep " ${HOST_BRIDGE_IP}/" | awk '{print $2}' | head -1)
    if [ -n "$BRIDGE" ]; then
        break
    fi
    i=$((i + 1))
    echo "waiting for sandbox bridge (attempt $i/30) ..."
    sleep 2
done

if [ -z "$BRIDGE" ]; then
    echo "ERROR: sandbox bridge with IP $HOST_BRIDGE_IP not found after 60s" >&2
    exit 1
fi

echo "sandbox bridge: $BRIDGE"

# Create or flush the MICRODOLPHIN_SANDBOX_EGRESS chain
iptables -N MICRODOLPHIN_SANDBOX_EGRESS 2>/dev/null || true
iptables -F MICRODOLPHIN_SANDBOX_EGRESS

# Allow established / related return traffic
iptables -A MICRODOLPHIN_SANDBOX_EGRESS \
    -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

# Allow egress to Squid (HTTP proxy port + transparent port)
iptables -A MICRODOLPHIN_SANDBOX_EGRESS \
    -p tcp -d "$SQUID_IP" --dport 3128 -j ACCEPT
iptables -A MICRODOLPHIN_SANDBOX_EGRESS \
    -p tcp -d "$SQUID_IP" --dport 3129 -j ACCEPT

# Allow callback to the platform API running on the host
iptables -A MICRODOLPHIN_SANDBOX_EGRESS \
    -p tcp -d "$HOST_BRIDGE_IP" --dport 3000 -j ACCEPT

# Allow the agent's model calls to the API's LLM gateway (/internal/agent-llm,
# apps/api/src/services/llm-gateway). With the gateway on, a sandbox holds no
# provider key and http://api:3000 is the only way it can reach a model; without
# this rule every call times out and a turn ends having made no LLM call at all
# (seen exactly that way on a host-bridge setup, 2026-10-18).
#
# Unlike a host-bridge setup, Vessel's API is a CONTAINER on this bridge, not the host, so
# the destination is that container's address and the packet is FORWARDed
# (bridge netfilter) — no INPUT rule is needed. Port 3000 on that one address
# and nothing else: not the preview proxy on 3100, not any other member of the
# network.
#
# NOT RUN TODAY: the compose stack has no net-init service, so nothing applies
# this script (docs/audit-2026-12-28.md). When it is wired in, pin the api
# service's ipv4_address on vessel_sandbox and pass it as API_SANDBOX_IP. Left
# unset the rule is skipped, loudly — an ACCEPT with no destination would open
# port 3000 on every sandbox to every other.
if [ -n "$API_SANDBOX_IP" ]; then
    iptables -A MICRODOLPHIN_SANDBOX_EGRESS \
        -p tcp -d "$API_SANDBOX_IP" --dport 3000 -j ACCEPT
else
    echo "WARNING: API_SANDBOX_IP is unset, so sandboxes cannot reach the LLM gateway (api:3000); model calls will fail if VESSEL_AGENT_LLM_GATEWAY_URL is set." >&2
fi

# Allow DNS via host resolver
iptables -A MICRODOLPHIN_SANDBOX_EGRESS \
    -p udp -d "$HOST_BRIDGE_IP" --dport 53 -j ACCEPT
iptables -A MICRODOLPHIN_SANDBOX_EGRESS \
    -p tcp -d "$HOST_BRIDGE_IP" --dport 53 -j ACCEPT

# REMOVED (Vessel, T006) — SECURITY.
#
# The original configuration allowed every sandbox to open raw TCP connections to the
# platform's own host-published datastores:
#
#     for SVC_PORT in 5433 5434 6379 9000; do
#         iptables -A ..._EGRESS -p tcp -m conntrack \
#             --ctorigdst "$HOST_BRIDGE_IP" --ctorigdstport "$SVC_PORT" -j ACCEPT
#     done
#
#   5433 = the platform's main Postgres   5434 = a second Postgres
#   6379 = the platform's Redis           9000 = the platform's object store
#
# Those four rules meant any code a user ran in their own workspace container — or any
# code the agent was persuaded to write — could reach the platform database that holds
# every other user's data, the Redis holding session revocation state, and the artifact
# bucket. The isolation stack above it (gVisor, cap-drop, seccomp, AppArmor, a Squid
# domain allowlist) was all bypassed by four ACCEPT lines.
#
# Nothing in Vessel needs them: workspace containers talk to the platform only through
# the agent, and platform services reach the container, not the other way round.

# Allow raw Postgres/TLS egress (5432) for `drizzle-kit push` schema migrations.
# The generated app's RUNTIME db traffic uses Neon's serverless driver over
# HTTPS/443 through Squid (domain-allowlisted in squid.conf), but `drizzle-kit
# push` — run by the platform at preview boot to apply a web-db or mobile-backend
# schema — speaks the raw Postgres wire protocol on 5432, which Squid cannot
# proxy. Neon sits behind dynamic cloud IPs, so allow 5432 by PORT (to tighten,
# pin Neon's published CIDRs with -d). Without it, tables are never created and
# every DB route 500s "relation does not exist".
iptables -A MICRODOLPHIN_SANDBOX_EGRESS -p tcp --dport 5432 -j ACCEPT

# Rate-limited log + drop everything else
iptables -A MICRODOLPHIN_SANDBOX_EGRESS \
    -m limit --limit 5/min \
    -j LOG --log-prefix "sandbox-egress-drop: " --log-level 4
iptables -A MICRODOLPHIN_SANDBOX_EGRESS -j DROP

# Hook into DOCKER-USER so our chain fires before Docker's ACCEPT rules.
# The -C check makes this idempotent across container restarts.
iptables -C DOCKER-USER -i "$BRIDGE" -j MICRODOLPHIN_SANDBOX_EGRESS 2>/dev/null \
    || iptables -I DOCKER-USER 1 -i "$BRIDGE" -j MICRODOLPHIN_SANDBOX_EGRESS

echo "sandbox egress rules applied (bridge=$BRIDGE squid=$SQUID_IP host=$HOST_BRIDGE_IP)"
exec sleep infinity
