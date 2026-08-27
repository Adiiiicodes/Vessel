// Phase B2 — Security-hardened Docker container launcher.
//
// Single responsibility: build the dockerode `createContainer` options object
// with every required security flag from `microdolphin-open-decisions.html`
// §01 (gVisor runtime, --cap-drop=ALL, --no-new-privileges, seccomp+AppArmor
// profiles, Squid egress proxy, sandbox network) and start the container.
//
// The launcher returns the running container's id and bridge IP. Anton
// later listens on bridgeIp:3000 inside the container; CoreService's
// The host-side controller connects to that endpoint over the sandbox network.
//
// Profile / runtime flags can be opted out via empty-string env vars so
// the unit test tier (and dev VPSes without gVisor installed) keep working.

import { readFile } from 'node:fs/promises';
import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';
import { AppError } from '@vessel/shared';
import { buildOpencodeConfigContent } from '../controller/opencode-config.js';

/**
 * In-container port of the SECOND dev server, used only by DUAL web+mobile
 * projects: the website's Next/Vite owns :3000 (published as previewPort) and the
 * mobile app's `expo start --web` owns this one, so both previews are live at once
 * behind their own hosts (`<projectId>` and `mobile-<projectId>`).
 *
 * Single-engine projects never bind it — the binding just sits idle.
 */
/**
 * The primary dev server's port INSIDE the container. The same number in every
 * container — namespaces make them unrelated — and never allocated (ADR-0001).
 */
export const CONTAINER_PREVIEW_PORT = 3000;
export const MOBILE_DEV_SERVER_PORT = 3001;

export interface LaunchSpec {
  /** Used for container name + label. Optional for warm-pool builds. */
  projectId?: string;
  containerId: string;             // pre-allocated UUID; used for label + DB tracking
  imageId: string;                 // warm pool: microdolphin/sandbox-base:latest (WARM_POOL_IMAGE)
  previewPort: number;
  backendPort: number;
  /**
   * Named Docker volume to bind at `/app` (ADR-0002). Present for a container
   * that belongs to a workspace; absent for a warm-pool build, which does not
   * yet know which workspace will claim it.
   */
  workspaceVolume?: string;
}

export interface LaunchResult {
  containerId: string;             // returned from dockerode
  bridgeIp: string;                // resolved via inspect; used to reach the agent
}

/**
 * Make a Redis URL reachable from inside a sandbox container.
 *
 * Project containers run on the `vessel_sandbox` bridge network, where
 * `localhost` is the container itself — not the host. CoreService's own
 * REDIS_URL is typically a loopback address (redis://localhost:6379) pointing
 * at a host-published Redis, so injecting it verbatim makes Anton's checkpointer
 * silently fall back to in-memory. Rewrite only loopback hosts to
 * `host.docker.internal`, which resolves to the host gateway via the ExtraHosts
 * mapping added in buildCreateOptions. Real (non-loopback) Redis hosts in prod
 * pass through untouched.
 */
export function containerReachableRedisUrl(url: string): string {
  return url.replace(
    /^(rediss?:\/\/(?:[^@/]*@)?)(localhost|127\.0\.0\.1|\[::1\]|::1)(?=[:/]|$)/i,
    '$1host.docker.internal',
  );
}

/**
 * Make a Postgres DSN reachable from inside a sandbox container.
 *
 * The baked IC service reads POSTGRES_DSN and connects to the ONE shared IC
 * audit Postgres. A loopback host in a DSN is typically
 * (the compose `ic-postgres` published on the host), which inside the sandbox
 * network points at the container itself. Rewrite only loopback hosts to
 * `host.docker.internal` (resolved via the ExtraHosts gateway mapping). Real
 * (non-loopback) Postgres hosts in prod pass through untouched.
 */
export function containerReachablePostgresDsn(dsn: string): string {
  return dsn.replace(
    /^(postgres(?:ql)?:\/\/(?:[^@/]*@)?)(localhost|127\.0\.0\.1|\[::1\]|::1)(?=[:/]|$)/i,
    '$1host.docker.internal',
  );
}

/**
 * Make an http(s) endpoint URL reachable from inside a sandbox container.
 *
 * Anton's publish pipeline uploads generated artifacts to MinIO via MINIO_ENDPOINT.
 * CoreService's own MINIO_ENDPOINT is typically a loopback URL
 * (http://localhost:9000 pointing at the host-published MinIO), which inside the
 * sandbox network is the container itself — so Anton's head_bucket/create_bucket
 * gets ECONNREFUSED and the artifact never uploads. Rewrite only loopback hosts
 * to `host.docker.internal` (resolved via the ExtraHosts gateway mapping); real
 * (non-loopback) endpoints in prod pass through untouched. host.docker.internal
 * is already in the egress proxy NO_PROXY list, so the upload bypasses Squid.
 */
export function containerReachableHttpEndpoint(url: string): string {
  return url.replace(
    /^(https?:\/\/(?:[^@/]*@)?)(localhost|127\.0\.0\.1|\[::1\]|::1)(?=[:/]|$)/i,
    '$1host.docker.internal',
  );
}

/**
 * Resolve the live Docker container for a sandbox tracking id.
 *
 * Warm-pool containers are created WITHOUT an explicit `name`, so Docker assigns
 * a friendly random name (e.g. `magical_lamport`) and the tracking UUID can no
 * longer be passed to `docker.getContainer()` directly. Every launched container
 * carries the tracking id as the `vessel.container_id` label, so we look it
 * up by that label and return the real Docker handle.
 *
 * Falls back to a direct `getContainer(trackingId)` when no labelled container
 * matches — so a value that is already a real Docker id/name (legacy or
 * project-attached containers) keeps resolving exactly as before. This makes the
 * helper safe to use at every container-access site.
 */
export async function resolveSandboxContainer(
  docker: Dockerode,
  trackingId: string,
): Promise<Dockerode.Container> {
  try {
    const matches = await docker.listContainers({
      all: true,
      filters: JSON.stringify({ label: [`vessel.container_id=${trackingId}`] }),
    });
    if (matches[0]) return docker.getContainer(matches[0].Id);
  } catch {
    // fall through to the direct lookup below
  }
  return docker.getContainer(trackingId);
}

export class ContainerLauncher {
  constructor(
    private readonly docker: Dockerode,
    private readonly config: AppConfig,
    private readonly log?: FastifyBaseLogger,
  ) {}

  /**
   * Build the dockerode CreateContainerOptions. Exposed for unit-test
   * snapshotting; production callers use `launch()`.
   */
  buildCreateOptions(spec: LaunchSpec, seccompJson?: string): Dockerode.ContainerCreateOptions {
    const d = this.config.docker;

    // SecurityOpt list: no-new-privileges always, seccomp + apparmor only
    // when their profile paths are non-empty.
    // Docker API needs the JSON content inline — callers must pre-read the file.
    const securityOpt: string[] = ['no-new-privileges'];
    if (seccompJson) {
      securityOpt.push(`seccomp=${seccompJson}`);
    }
    if (d.apparmorProfileName) {
      securityOpt.push(`apparmor=${d.apparmorProfileName}`);
    }

    const hostConfig: Dockerode.HostConfig = {
      // gVisor runtime — empty string lets Docker use its default. The B8
      // runbook installs runsc and patches /etc/docker/daemon.json so this
      // value resolves; if missing on a host, container create will fail
      // loud (which is the intended behavior in production).
      ...(d.gvisorRuntimeName ? { Runtime: d.gvisorRuntimeName } : {}),
      CapDrop: ['ALL'],
      // The PID-1 supervisor (entrypoint.sh) runs as root and setpriv's into each
      // engine's unprivileged uid (anton/dax/ic) to launch the always-on Anton,
      // Dax, and IC services. setpriv/setuid require CAP_SETUID + CAP_SETGID, which
      // cap-drop=ALL removes — so add them back (mirrors v1's sandbox-base). gVisor
      // remains the isolation boundary; the engine processes are capless non-root
      // after the uid switch. SANDBOX_CAP_ADD can extend this set.
      // SETUID/SETGID: the entrypoint drops from root into `vessel`.
      // CHOWN/FOWNER: the agent owns /app and must be able to manage its own
      // tree — chown a file it created, rename over one, fix a mode. Without
      // them a workspace can reach a state nothing inside it can repair, which
      // is what the old double-sweep and uid-probing workarounds existed for.
      // CapDrop:ALL remains the base; these four are the whole grant.
      CapAdd: ['SETUID', 'SETGID', 'CHOWN', 'FOWNER', ...d.sandboxCapAdd],
      SecurityOpt: securityOpt,
      Memory: d.memoryLimit,
      CpuQuota: d.cpuQuota,
      // Attach to the sandbox network. The API is on it too, which is what makes
      // dialing a container bridge IP possible at all (ADR-0001).
      //
      // The publishHostPorts branch drops back to Docker's default bridge, for
      // Docker Desktop only — its daemon runs in a VM that cannot route from the
      // host to a bridge IP, so a developer there reaches previews through
      // published ports instead. Default off.
      ...(d.publishHostPorts ? {} : { NetworkMode: d.sandboxNetworkName }),
      // Map host.docker.internal → host gateway so the injected REDIS_URL (and
      // any other loopback-rewritten host) resolves from inside the container.
      // On Linux this entry is required; Docker resolves `host-gateway` to the
      // docker0 gateway (172.17.0.1) at create time.
      //
      // PROD CAVEAT: the sandbox egress firewall only ALLOWs the infra ports
      // (Postgres 5434/5433, Redis 6379, MinIO 9000) to the SANDBOX bridge
      // gateway (HOST_BRIDGE_IP, 172.31.0.1). If host.docker.internal resolves
      // to docker0's 172.17.0.1 instead, the in-container IC/Dax connections to
      // Postgres/Redis are DROP'd and time out on boot — the engine never goes
      // healthy and every claim fails the readiness gate. When configured, pin
      // host.docker.internal to the sandbox gateway IP so DNS and the firewall
      // agree. Empty (local dev / no firewall) ⇒ keep Docker's host-gateway.
      ExtraHosts: [
        `host.docker.internal:${d.sandboxHostGatewayIp || 'host-gateway'}`,
      ],
      // ADR-0001 — SANDBOXES PUBLISH NOTHING TO THE HOST.
      //
      // The API attaches to the sandbox network and dials container bridge IPs
      // (`http://172.31.x.y:3000`). Publishing was never about reachability: it
      // was about a host process being unable to route to a bridge IP, and the
      // API is no longer a host process. What publishing did cost was a hard
      // ceiling of ~100 concurrent workspaces (one host port each from the
      // 8100-8200 range) and a PortAllocator managing scarcity that publishing
      // itself manufactured. Container ports are per-namespace; :3000 in one
      // container has nothing to do with :3000 in another.
      //
      // ExposedPorts below is kept, so `docker inspect` still advertises what a
      // container serves. Only the host BINDINGS are gone.
      ...(d.publishHostPorts
        ? {
            // ESCAPE HATCH, default off. Exists for exactly one reason: Docker
            // Desktop on macOS/Windows runs the daemon inside a VM and CANNOT
            // route from the host to a container bridge IP. A developer there
            // needs published ports to reach a preview without the edge. Docker
            // picks every host port (empty HostPort) — never PortAllocator, so
            // a binding is released with its container and there is no row to
            // leak. A development affordance, not a deployment mode.
            PortBindings: {
              '3000/tcp': [{ HostIp: '127.0.0.1' }],
              '3001/tcp': [{ HostIp: '127.0.0.1' }],
              '5000/tcp': [{ HostIp: '127.0.0.1' }],
              '8000/tcp': [{ HostIp: '127.0.0.1' }],
            },
          }
        : {}),
      // ADR-0002: the workspace's files live on a volume from the container's
      // first instruction, not copied in after it starts. A crash mid-run then
      // costs nothing, because /app was never only in the writable layer.
      //
      // MEASURED: binding costs ~224ms when the image has nothing at /app, and
      // ~17.7s when it has 448MB there — Docker seeds an empty volume from the
      // image. `/app` MUST stay empty in the sandbox image; stage templates
      // after the bind, never bake them at the mount point.
      ...(spec.workspaceVolume ? { Binds: [`${spec.workspaceVolume}:/app`] } : {}),
      // /tmp must be writable — the agent writes transient files there.
      Tmpfs: {
        '/tmp': 'rw,nosuid,nodev,size=512m',
      },
      RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
    };

    return {
      // No `name` — let Docker assign a friendly random name (e.g. magical_lamport).
      // The tracking UUID is attached as the `vessel.container_id` label
      // (see Labels below); every container lookup goes through
      // `resolveSandboxContainer()`, which finds the container by that label. Do
      // NOT reintroduce `name: spec.containerId` — but equally, never look a warm
      // container up via `getContainer(uuid)` directly, or it 404s and the pool
      // treats every container as a dead orphan and spawns unboundedly.
      Image: spec.imageId,
      // Run PID 1 (tini → entrypoint.sh) as root so the supervisor can setpriv
      // into each engine's owner uid and start Anton (:8000), Dax (:8001) and IC
      // (:8080) as always-on services — each reading its own engine-private 0750
      // tree as its owner. Root holds NO capabilities except the CAP_SETUID/SETGID
      // added above (needed for the uid switch); gVisor is the isolation boundary.
      // Per-engine recovery: core-services `docker exec --user <engine>` a
      // *-server.sh script to restart a crashed engine.
      User: 'root',
      // Advertised, not published. `docker inspect` reports these so a reader
      // can see what the container serves; nothing is bound on the host.
      // :8001 and :8080 were the retired Dax and IC services (T009) and are gone.
      ExposedPorts: {
        '3000/tcp': {}, // primary dev server
        '3001/tcp': {}, // second dev server on a dual web+mobile project
        '5000/tcp': {}, // generated backend
        '8000/tcp': {}, // vessel-agent (opencode serve)
      },
      Env: this.buildEnvVars(spec),
      Labels: {
        'vessel.runner': 'true',
        'vessel.container_id': spec.containerId,
        ...(spec.projectId ? { 'vessel.project_id': spec.projectId } : {}),
      },
      HostConfig: hostConfig,
    };
  }

  /**
   * Environment variables exposed inside the container. The Anton process
   * reads these on boot. EGRESS_PROXY also drives the OS-level proxy env
   * so child processes (npm, pip, curl) route through Squid.
   */
  private buildEnvVars(spec: LaunchSpec): string[] {
    const d = this.config.docker;
    const env: string[] = [
      `CONTAINER_ID=${spec.containerId}`,
      `PREVIEW_PORT=${spec.previewPort}`,
      `BACKEND_PORT=${spec.backendPort}`,
      // In-container port of a DUAL project's SECOND dev server (Expo web from
      // /app/mobile-app). Published to a Docker-assigned host port; see PortBindings.
      `MOBILE_PORT=${MOBILE_DEV_SERVER_PORT}`,
      `CORE_SERVICES_URL=${d.coreServicesUrl}`,
      `INTERNAL_TOKEN=${this.config.internal.sharedSecret}`,
    ];
    if (spec.projectId) {
      env.push(`PROJECT_ID=${spec.projectId}`);
    }

    // Anton's checkpointer + publish pipeline read REDIS_URL. CoreService never
    // injected it, so Anton defaulted to redis://localhost:6379 (the container
    // itself) and silently fell back to the in-memory checkpointer — losing
    // pipeline resumability. Inject a container-reachable URL derived from
    // CoreService's own Redis config.
    env.push(`REDIS_URL=${containerReachableRedisUrl(this.config.redis.url)}`);

    // ── MinIO (artifact store) env for the publish pipeline ───────────────────
    // The agent zips the generated project and uploads it via MINIO_ENDPOINT.
    // Without these it would fall back to http://localhost:9000 — which inside
    // the sandbox network is the container itself, giving ECONNREFUSED on
    // head_bucket/create_bucket and losing the artifact. Inject the API's own
    // MinIO config, loopback-rewritten to host.docker.internal so it resolves
    // to the host-published MinIO.
    env.push(
      `MINIO_ENDPOINT=${containerReachableHttpEndpoint(this.config.minio.endpoint)}`,
      `MINIO_ACCESS_KEY=${this.config.minio.accessKey}`,
      `MINIO_SECRET_KEY=${this.config.minio.secretKey}`,
      `MINIO_BUCKET=${this.config.minio.bucket}`,
    );

    // The in-container agent validates the X-Internal-Secret it receives, and
    // signs its own callbacks with the same value. ONE secret for both
    // directions — the three-secret split (ANTON_/DAX_/IC_) it replaces was
    // pure env drift, and a mismatch 401'd every generation.
    env.push(`INTERNAL_SHARED_SECRET=${this.config.internal.sharedSecret}`);

    // Mobile preview transport. With EXPO_TUNNEL=1, the agent runs `expo start --tunnel`
    // and publishes a PUBLIC exp://…exp.direct URL (the LAN bridge IP a co-located
    // container advertises is unreachable from a real phone). Injected as process
    // env so it wins over the engine's baked .env default. EXPO_TOKEN is the
    // Expo/ngrok auth token so the tunnel authenticates instead of timing out.
    if (this.config.mobile.expoTunnelEnabled) {
      env.push('EXPO_TUNNEL=1');
    }
    if (this.config.mobile.expoToken) {
      env.push(`EXPO_TOKEN=${this.config.mobile.expoToken}`);
    }
    // ngrok authtoken for the tunnel itself (distinct from EXPO_TOKEN, which is
    // for EAS .apk builds). It is read as settings.ngrok_authtoken and passed
    // NGROK_AUTHTOKEN into the `expo start --tunnel` subprocess; without it the
    // tunnel runs unauthenticated and fails "took too long to connect".
    if (this.config.mobile.ngrokAuthtoken) {
      env.push(`NGROK_AUTHTOKEN=${this.config.mobile.ngrokAuthtoken}`);
    }

    // Mobile preview via the SELF-HOSTED proxy (expo-proxy strategy) — the
    // reliable alternative to the ngrok tunnel. core-services' preview proxy
    // fronts the generated app's Metro server on the preview domain
    // (`{projectId}<hostSuffix>`) and forwards to this container's own bridge IP
    // (the host reaches container bridge IPs directly — no port publish needed).
    // We tell the agent the PUBLIC base URL its Metro must advertise (so the manifest's
    // bundle/asset URLs point at the proxy, not the unreachable internal IP) and
    // to use `auto` so it advertises its bridge IP as the proxy upstream. The agent
    // takes the proxy path only when EXPO_TUNNEL is OFF and PREVIEW_PUBLIC_BASE is
    // set; `{project_id}` is substituted per generation. Injected only when
    // a preview host suffix is configured (i.e. the proxy domain exists).
    if (this.config.preview?.hostSuffix && !this.config.mobile.expoTunnelEnabled) {
      const scheme = this.config.preview.publicScheme || 'https';
      env.push(
        `PREVIEW_PUBLIC_BASE=${scheme}://{project_id}${this.config.preview.hostSuffix}`,
        'PREVIEW_UPSTREAM_HOST=auto',
      );
    }

    // LLM provider key used by the in-container IC classifier (and the Anton/Dax
    // engines on the IC-routing path). Passed through only when configured.
    // `config.openrouter.apiKey/baseUrl` are already resolved to the LIVE ROUTE
    // (app.config.ts), so these carry DeepInfra's key + endpoint when the toggle
    // is on and os.environ overrides any baked .env.
    if (this.config.openrouter.apiKey) {
      env.push(`OPENROUTER_API_KEY=${this.config.openrouter.apiKey}`);
    }
    if (this.config.openrouter.baseUrl) {
      env.push(`OPENROUTER_BASE_URL=${this.config.openrouter.baseUrl}`);
    }

    // The opencode harness reads its key through the AI SDK, and each SDK reads
    // its OWN env var name — `@ai-sdk/deepinfra` calls `loadApiKey` with
    // `environmentVariableName: 'DEEPINFRA_API_KEY'` (verified in the installed
    // 2.0.41 package). So on the DeepInfra route the key has to arrive under
    // THAT name; the OPENROUTER_API_KEY above is invisible to it, and the
    // sealed config deliberately does not carry the secret inline. Pushed only
    // on the DeepInfra route, so the container env is unchanged when the toggle
    // is off.
    if (this.config.llmRoute === 'deepinfra' && this.config.openrouter.apiKey) {
      env.push(`DEEPINFRA_API_KEY=${this.config.openrouter.apiKey}`);
    }

    // ── Astra (opencode harness) container env (Astra migration, Astra_Plan §6) ──
    // The Controller drives `opencode serve` inside the container. Inject the
    // SEALED opencode config (single source of truth in TS — closes the provider
    // leak paths), pin the session DB to an absolute path inside the /app volume
    // (so it survives hydrate/dehydrate), and disable every network fetch so the
    // sandbox stays offline. models-fetch OFF ⇒ opencode's `cost` field is 0 ⇒ the
    // Controller spend-watchdog meters tokens itself (D9). Only OPENROUTER_API_KEY
    // reaches the container — every other provider key is scrubbed by omission
    // (ANTHROPIC/OPENAI/GEMINI/GROQ/OPENCODE_API_KEY are never pushed here).
    env.push(
      `OPENCODE_CONFIG_CONTENT=${buildOpencodeConfigContent({
        model: this.config.agent.model,
        smallModel: this.config.agent.smallModel,
        plannerModel: this.config.agent.plannerModel || undefined,
      })}`,
      `OPENCODE_DB=${this.config.agent.opencodeDb}`,
      'OPENCODE_DISABLE_MODELS_FETCH=1',
      'OPENCODE_DISABLE_AUTOUPDATE=1',
      'OPENCODE_DISABLE_PROJECT_CONFIG=1',
    );

    // WEB SEARCH — off unless an Exa key is configured.
    //
    // opencode ships a `websearch` tool, and until now it was DEAD in every
    // generation: `ToolRegistry.tools` filters it out unless the provider is
    // opencode's own or one of the Exa/Parallel flags is set (see
    // Astra/packages/opencode/src/tool/registry.ts `webSearchEnabled`), and
    // core-services set neither. We run on OpenRouter, so the tool was silently
    // removed from the model's toolset on every single run — a model that wanted
    // to look something up simply could not, and nothing said so.
    //
    // BOTH variables are required and they do different jobs: the flag lets the
    // tool into the registry, the key is what `mcp-websearch.ts` puts in the Exa
    // MCP URL. Setting one without the other yields a tool that exists and fails.
    //
    // > [!important]
    // > This also needs `mcp.exa.ai` on the sandbox egress allowlist. The
    // > container's traffic goes through Squid, so without that rule the tool is
    // > present, is offered to the model, and every call fails on connect —
    // > which is worse than not having it at all.
    if (this.config.agent.exaApiKey) {
      env.push(
        'OPENCODE_ENABLE_EXA=true',
        `EXA_API_KEY=${this.config.agent.exaApiKey}`,
      );
    }

    // Build NO_PROXY list for the egress proxy.
    if (d.egressProxyEnforced && d.egressProxy) {
      const noProxyHosts = ['localhost', '127.0.0.1', 'host.docker.internal'];
      env.push(
        `EGRESS_PROXY=${d.egressProxy}`,
        `HTTP_PROXY=${d.egressProxy}`,
        `HTTPS_PROXY=${d.egressProxy}`,
        `NO_PROXY=${noProxyHosts.join(',')}`,
      );
    }

    // Manifest-driven codegen flags (see MANIFEST_DRIVEN_CODEGEN_PLAN.md). The
    // engine defaults these ON in anton-server.sh; forward any that core-services'
    // own env OVERRIDES so an operator can flip the new pipeline off (revert to
    // the ReAct path) or tune a single sub-flag WITHOUT rebuilding the engine
    // image — just set it in core-services' env and recycle the warm pool. When
    // unset here, the engine's baked default (ON) wins. Forward an explicitly
    // EMPTY value too (v !== undefined, no v !== '' filter): the engine's
    // `${VAR-true}` (no colon) only defaults when the var is truly unset, so an
    // operator setting ANTON_MANIFEST_CODEGEN="" to disable must reach the
    // container as `ANTON_MANIFEST_CODEGEN=` rather than being dropped here.
    return env;
  }

  /**
   * Create the container, start it, and return the running container's id
   * and bridge IP. On any failure the partially-created container is
   * force-removed so we never leak resources.
   */
  async launch(spec: LaunchSpec): Promise<LaunchResult> {
    const started = Date.now();
    const seccompJson = this.config.docker.seccompProfilePath
      ? await readFile(this.config.docker.seccompProfilePath, 'utf-8')
      : undefined;
    const opts = this.buildCreateOptions(spec, seccompJson);
    let containerId: string | null = null;
    try {
      const container = await this.docker.createContainer(opts);
      containerId = container.id;
      await container.start();
      const bridgeIp = await this.resolveBridgeIp(container);
      if (!bridgeIp) {
        throw new AppError('Container started but bridge IP is empty', {
          code: 'CONTAINER_NO_BRIDGE_IP',
          statusCode: 500,
        });
      }
      this.log?.info(
        {
          op: 'container.launch',
          containerId: container.id,
          projectId: spec.projectId,
          previewPort: spec.previewPort,
          backendPort: spec.backendPort,
          bridgeIp,
          durationMs: Date.now() - started,
        },
        'container_launched',
      );
      return { containerId: container.id, bridgeIp };
    } catch (err) {
      // Cleanup: if the container was created but failed to start (or inspect
      // failed), force-remove it. Best-effort — never let cleanup hide the
      // original error.
      if (containerId) {
        try {
          await this.docker.getContainer(containerId).remove({ force: true });
        } catch {
          // ignore
        }
      }
      this.log?.error(
        { err, op: 'container.launch.failed', projectId: spec.projectId },
        'container_launch_failed',
      );
      throw err;
    }
  }

  /**
   * Read the container's sandbox-network IP, tolerating Docker's start→IPAM lag.
   *
   * On the Docker Desktop (Windows/macOS) VM-backed daemon, `start()` can resolve
   * a few dozen ms before the IPAM-assigned address is surfaced into
   * NetworkSettings.Networks — so a single inspect() intermittently reads an
   * empty IP and the launch fails with CONTAINER_NO_BRIDGE_IP even though the
   * network is healthy. Poll briefly until the IP appears. In the normal case the
   * very first inspect already has it, so this adds no latency. If the container
   * has exited in the meantime, surface THAT (with its exit code) instead of a
   * misleading "bridge IP is empty" — a dead container can never get an IP.
   */
  private async resolveBridgeIp(container: Dockerode.Container): Promise<string> {
    const netName = this.config.docker.sandboxNetworkName;
    const pollMs = 100;
    const timeoutMs = 3000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const info = await container.inspect();
      if (info.State?.Running === false) {
        throw new AppError(
          `Container exited during launch (exit code ${info.State.ExitCode ?? 'unknown'})`,
          { code: 'CONTAINER_EXITED_ON_LAUNCH', statusCode: 500 },
        );
      }
      const networks = info.NetworkSettings?.Networks ?? {};
      // Prefer the named sandbox network; fall back to whichever network the
      // container ended up on (dev envs may not have the named net configured).
      const ip =
        networks[netName]?.IPAddress ||
        Object.values(networks).find((n) => n?.IPAddress)?.IPAddress ||
        '';
      if (ip) return ip;
      if (Date.now() >= deadline) return '';
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}
