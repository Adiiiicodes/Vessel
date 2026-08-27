# ADR-0001 — No host port publishing for sandboxes

**Status:** accepted · **Date:** 2026-08-27 · **Supersedes:** the old
`8100–8200` preview port range

## Context

Every project container in the original design published its dev-server port to
the host, and the API reached previews by dialing `http://127.0.0.1:<hostPort>`.
That works under exactly one assumption: **the API is a host process**.

It no longer is. Since T025 the API runs in a container, and inside that
container `127.0.0.1` is the API itself. The existing code does not fail loudly
under this change — it connects to the wrong thing, or to nothing, and reports a
preview as unreachable. T028 found a concrete instance already in the tree:
`verifyPreviewServing` fetched `127.0.0.1:${previewPort}` and would have answered
confidently and wrongly had anything called it.

Three further problems come from the same root:

1. **A hard ceiling of ~100 concurrent workspaces.** The range is 8100–8200, one
   host port per preview.
2. **One port per workspace.** A project with a web server *and* an API *and* a
   database UI needs three, and the model has room for one.
3. **`PortAllocator` exists to manage a scarce resource that is not scarce.**
   Every container has its own network namespace; port 3000 in one is unrelated
   to port 3000 in another. The scarcity was manufactured by publishing.

## Decision

**Sandboxes publish nothing to the host.** `vessel-api` (and later `vessel-hub`)
attach to the `vessel_sandbox` network and dial container bridge IPs directly —
`http://172.31.x.y:3000`.

The container's own ports stay unchanged and unallocated: a dev server binds
3000 inside its namespace because that is what dev servers do, and nothing
outside needs to agree on it.

`ExposedPorts` is kept so `docker inspect` still advertises what a container
serves. `PortBindings` goes.

### The one escape hatch

`SANDBOX_PUBLISH_HOST_PORTS`, default **false**. It exists solely because Docker
Desktop on macOS and Windows runs the daemon in a VM and **cannot route from the
host to a container bridge IP**. A developer on Desktop who wants to reach a
preview without going through the edge needs published ports. It is a
development affordance, not a supported deployment mode; production and this
Linux build host both run with it off.

## Consequences

**Gained**
- The ~100-workspace ceiling disappears. The limit becomes memory, which is the
  real constraint.
- A workspace can serve arbitrarily many ports. This is what makes the
  `<port>-<workspaceId>.live.<domain>` lane grammar possible (T035).
- No allocation, no leak, no reclamation. `PortAllocator` and the
  `port_allocations` table can go (T037).
- The API is reachable-by-design from inside the sandbox network, which is where
  it now lives.

**Cost**
- **The API container must be attached to `vessel_sandbox`.** Already done in
  T026, and the network's subnet is pinned to `172.31.0.0/16` precisely so the
  iptables egress rules keep matching (T019).
- A bridge IP is not stable across a container restart, so the registry must
  store the IP *and* be rewritten on resume — which it already is, for the
  TTL-expiry reason recorded in `resume.service.ts`.
- Anything reaching a preview from outside the sandbox network must go through
  the edge. That is the intended path anyway.

## Files that must change

| task | change |
|---|---|
| **T033** | `container-launcher.ts` — remove `PortBindings`, keep `ExposedPorts`, gate the escape hatch |
| **T034** | `preview.types.ts`, `preview-registry.ts` — `PreviewTarget` carries `containerIp` and named ports |
| **T035** | `preview-proxy.server.ts`, `preview-proxy.util.ts` — dial the container IP; lane grammar `<port-or-name>-<workspaceId>` |
| **T036** | `pipeline.service.ts` — `earlyRegisterPreviewWhenHealthy`, `probePreviewPortHealthy`, route probes dial bridge IPs |
| **T037** | `port-allocator.ts`, `container.service.ts`, the baseline schema — retire preview/backend port allocation |
| **T038–T039** | `container-launcher.ts`, `volume.service.ts` — mount the workspace volume at creation |

## Notes

`config.docker.publishHostPorts` already exists and is already read in
`getContainerEndpoints`, which returns `127.0.0.1` when it is on and a bridge IP
when it is off. The branch was written for this decision before the decision was
recorded; this ADR makes the default the rule rather than the exception.

## Implementation

The "files that must change" table above, as it actually landed.

| what | where |
|---|---|
| `PortBindings` gone, `ExposedPorts` kept, the escape hatch gated | `apps/api/src/services/sandbox/container-launcher.ts` |
| `PreviewTarget` carrying a container IP and named ports | `apps/api/src/services/preview/preview.types.ts`, `preview.registry.ts` |
| The lane grammar `<port-or-name>-<workspaceId>` and the proxy that dials a bridge IP | `apps/api/src/services/preview/preview-proxy.server.ts`, `preview-proxy.util.ts`, and `preview-lane-grammar.test.ts` beside them |
| Health probes and early registration against bridge IPs | `apps/api/src/services/run/preview.ts`, `apps/api/src/services/sandbox/` |
| The escape hatch itself | `SANDBOX_PUBLISH_HOST_PORTS`, read through `apps/api/src/config/env/`, set `"false"` in `infra/compose/docker-compose.yml` |
| The subnet this decision pins | `infra/compose/docker-compose.yml` → `networks.sandbox` (172.31.0.0/16, gateway .1), matched by `infra/iptables/apply-sandbox-rules.sh` |
| The edge route that is now the only way in from outside | `infra/edge/Caddyfile` → `*.live.vessel.localhost` |
| The hub, which resolves the same bridge addresses for files and ptys | `apps/hub/internal/fs/resolve.go` (`fs.SandboxNetwork`) |
