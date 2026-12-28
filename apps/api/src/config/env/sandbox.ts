// sandbox/ — Running a project container: the Docker daemon, resource limits, the isolation stack (gVisor / seccomp / AppArmor / egress proxy) and the warm pool.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const sandboxEnvSchema = {
  // Docker sandbox
  DOCKER_SOCKET_PATH: Type.String({ default: '/var/run/docker.sock' }),
  // Where the daemon is, when it is NOT a socket on this filesystem. Empty
  // (the default) means "use DOCKER_SOCKET_PATH", which is what the API does
  // when it runs on a host. In the compose stack it is
  // `tcp://docker-proxy:2375` — the socket proxy, which fronts the real socket
  // with an allow-list of Docker API prefixes, so the API container has no
  // socket mount and no docker group at all (T115). Same name and same
  // tcp://host:port form the docker CLI uses, deliberately: the hub is pointed
  // at the same proxy with the same variable, and one name across the two
  // services is one thing to change when the endpoint moves.
  DOCKER_HOST: Type.String({ default: '' }),
  // 4 GiB. The warm container now runs Anton (gunicorn) + Dax + IC as always-on
  // services, plus the generated project's dev-server/build — 512 MiB OOM-killed
  // them. Tune per host; this is the per-container hard cap.
  CONTAINER_MEMORY_LIMIT_BYTES: Type.String({ default: '4294967296' }),
  CONTAINER_CPU_QUOTA: Type.String({ default: '50000' }),
  CONTAINER_TTL_MINUTES: Type.String({ default: '30' }),
  SANDBOX_MAX_CONCURRENCY: Type.String({ default: '5' }),
  SANDBOX_BUILD_TIMEOUT_SECONDS: Type.String({ default: '300' }),
  SANDBOX_CLEANUP_INTERVAL_SECONDS: Type.String({ default: '60' }),
  // Sandbox container launch (B2)
  // Egress goes through Squid SNI proxy (allowlist); B7 ships the infra.
  // Empty values are treated as "feature disabled" in dev environments.
  SANDBOX_NETWORK_NAME: Type.String({ default: 'vessel_sandbox' }),
  // LOCAL DEV: publish the in-container engine service ports (Anton 8000, Dax
  // 8001, IC 8080) to 127.0.0.1 on docker-assigned host ports instead of putting
  // containers on a custom bridge network. On Docker Desktop the host cannot
  // route to a container's bridge IP, so host-side CoreService must reach the
  // engines over published loopback ports. PROD leaves this false and uses the
  // bridge network + bridge-IP addressing (SANDBOX_NETWORK_NAME).
  SANDBOX_PUBLISH_HOST_PORTS: Type.String({ default: 'false' }),
  // The host IP that `host.docker.internal` resolves to INSIDE sandbox
  // containers. Empty (default) ⇒ use Docker's `host-gateway` token, which on
  // Linux resolves to the docker0 gateway (172.17.0.1). PROBLEM: the sandbox
  // egress firewall (infra/iptables/apply-sandbox-rules.sh) only allows traffic
  // to the SANDBOX bridge gateway (HOST_BRIDGE_IP, 172.31.0.1) on the infra
  // ports (5434/6379/9000/…), so a docker0-gateway resolution gets DROP'd and
  // the in-container IC/Dax time out connecting to Postgres/Redis. Set this to
  // the sandbox bridge gateway IP (must equal the iptables HOST_BRIDGE_IP) so
  // DNS and firewall agree. Only used on the bridge-network (prod) path.
  SANDBOX_HOST_GATEWAY_IP: Type.String({ default: '' }),
  EGRESS_PROXY: Type.String({ default: 'http://squid:3128' }),
  EGRESS_PROXY_ENFORCED: Type.String({ default: 'true' }),
  // gVisor runtime — B8 installs runsc. Empty string skips runtime flag.
  GVISOR_RUNTIME_NAME: Type.String({ default: 'runsc' }),
  // seccomp / AppArmor profiles — B8 ships them. Empty string skips that flag.
  SECCOMP_PROFILE_PATH: Type.String({ default: '/etc/microdolphin/seccomp.json' }),
  APPARMOR_PROFILE_NAME: Type.String({ default: 'microdolphin' }),
  // Probe-and-degrade is the default: a configured layer above that this host
  // lacks is dropped with a `sandbox_isolation_layer_unavailable` error line and
  // the launch goes ahead (sandbox-isolation.ts). 'true' refuses the launch
  // instead — for hosts where running without a configured layer is not acceptable.
  SANDBOX_ISOLATION_STRICT: Type.String({ default: 'false' }),
  // Limits beyond memory and CPU (container-limits.ts). 0 switches one off.
  // Max tasks (threads count) in the container — the fork-bomb bound.
  SANDBOX_PIDS_LIMIT: Type.String({ default: '4096' }),
  // Largest single file a process may write, in MiB.
  SANDBOX_FSIZE_LIMIT_MB: Type.String({ default: '4096' }),
  // Open files per process. 0 = the daemon default.
  SANDBOX_NOFILE_LIMIT: Type.String({ default: '65536' }),
  // Size of the container's writable layer, e.g. `10G`. Empty = none. Opt-in:
  // Docker REJECTS container creation when the storage driver cannot enforce it
  // (overlay2 on xfs with pquota), so set it only after `docker info` shows that.
  SANDBOX_DISK_QUOTA: Type.String({ default: '' }),
  // Reachable URL for the sandbox -> API callback path
  CORE_SERVICES_URL: Type.String({ default: 'http://host.docker.internal:3000' }),
  // Warm container pool (V2 — Postgres-backed; B1)
  WARM_POOL_TARGET_SIZE: Type.String({ default: '5' }),
  WARM_POOL_REFILL_POLICY: Type.String({ default: 'on_demand' }),       // on_demand only for now
  MAX_CONCURRENT_REFILLS: Type.String({ default: '10' }),
  POOL_SAFETY_CHECK_INTERVAL_S: Type.String({ default: '30' }),
  COLD_START_FALLBACK: Type.String({ default: 'true' }),
  COLD_START_MAX_WAIT_MS: Type.String({ default: '15000' }),
  BACKEND_PORT_MIN: Type.String({ default: '9100' }),
  BACKEND_PORT_MAX: Type.String({ default: '9999' }),
  CONTAINER_INACTIVITY_STOP_MINUTES: Type.String({ default: '15' }),
  // D6 — the LIVE BACKEND tier. A partial/extend generation that produces a
  // companion `server/` leaves a REACHABLE api-<projectId> backend behind, and the
  // user develops their existing frontend against it for days. That is deliberately
  // NOT the preview lifecycle: the 15-minute idle reaper above would kill a backend
  // nobody happened to call, and the container-state cache would expire in
  // CONTAINER_TTL_MINUTES*2 and 503 the api- lane over a live container.
  //
  // This is the single most expensive knob in the product (Neon scales to zero on
  // its own; a held sandbox container does not), so the tier is EXPLICITLY bounded
  // rather than accidentally unbounded: the value below is the idle budget, real
  // api-<id> traffic renews it, and once it lapses the normal reapers reclaim the
  // container on their usual clock. 10080 = 7 days.
  LIVE_BACKEND_TTL_MINUTES: Type.String({ default: '10080' }),
  // The workspace base image the warm pool runs. Built from `sandbox/base`;
  // it bakes the vessel-agent harness, the project templates and the skills.
  // (It used to bake Anton + Dax + IC, all of which are gone.)
  WARM_POOL_IMAGE: Type.String({ default: 'vessel/sandbox-base:latest' }),
  // EXTRA Linux capabilities, on top of the four the launcher always grants
  // (SETUID, SETGID, CHOWN, FOWNER — see container-launcher). Comma-separated,
  // and empty by default because those four are the whole requirement: the
  // agent drops privilege to the workspace user, which owns /app outright.
  // Anything added here widens the sandbox, so add nothing without a reason.
  SANDBOX_CAP_ADD: Type.String({ default: '' }),
  // Dev-only: a host path to bind-mount Anton+Dax source over the baked-in code
  // for hot-reload (expects <path>/anton and <path>/dax). Empty in prod (the
  // image already contains both pipelines).
  BIND_MOUNT_SOURCE: Type.String({ default: '' }),

  // Minutes a project may sit in a non-terminal status before the janitor
  // considers it stuck and forces it to a terminal one.
  PROJECTS_JANITOR_STUCK_MIN: Type.String({ default: '60' }),
  // How long resume waits for the in-container agent to answer before giving up.
  RESUME_HEALTH_TIMEOUT_MS: Type.String({ default: '240000' }),
  // ── APK builds (Android artifact for a mobile-lane project) ───────────────
  APK_BUILD_ENABLED: Type.String({ default: 'true' }),
  // NOTE: still the original image name. Renaming it means building and
  // publishing the image under the new name first, so it is left alone here.
  APK_BUILDER_IMAGE: Type.String({ default: 'microdolphin/apk-builder:latest' }),
  APK_BUILD_VARIANT: Type.String({ default: 'release' }),
  APK_GRADLE_CACHE_VOLUME: Type.String({ default: 'md-gradle-cache' }),
  // Readiness budgets. Ceilings, not targets: the wait ends as soon as the dev
  // server actually answers.
  PREVIEW_READY_TIMEOUT_MS: Type.String({ default: '180000' }),
  EXPO_PREVIEW_READY_TIMEOUT_MS: Type.String({ default: '420000' }),
  PREVIEW_READY_PROGRESS_GRACE_MS: Type.String({ default: '60000' }),
  PREVIEW_READY_PROGRESS_MAX_EXTENSIONS: Type.String({ default: '3' }),
  // APK build worker limits.
  APK_BUILD_TIMEOUT_MS: Type.String({ default: '1500000' }),
  APK_BUILDER_MEMORY_MB: Type.String({ default: '5120' }),
  APK_BUILD_MAX_CONCURRENT: Type.String({ default: '1' }),
};
