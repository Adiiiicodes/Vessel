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
// Profile / runtime flags can be opted out via empty-string env vars, and a
// layer that is configured but missing on the host is dropped by the isolation
// probe (sandbox-isolation.ts) instead of failing every launch.

import { agentPassword } from '../../utils/agent-auth.util.js';
import { readFile } from 'node:fs/promises';
import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';
import { AppError } from '@vessel/shared';
import { buildOpencodeConfigContent } from '../controller/opencode-config.js';
import { llmGatewayBase, llmGatewayToken } from '../llm-gateway/token.js';
import { resolveContainerLimits } from './container-limits.js';
import {
  hostIsolationProbe,
  probeSandboxIsolation,
  type IsolationConfig,
  type IsolationProbeDeps,
  type SandboxIsolation,
} from './sandbox-isolation.js';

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
 * A workspace container reaches NO platform service.
 *
 * There were three loopback-rewriting helpers here — for Redis, for Postgres and
 * for MinIO — each making a platform endpoint dialable from inside the sandbox
 * so the engine could reach the checkpointer, the audit database and the
 * artifact store. Every one of those consumers was part of Anton, and Anton is
 * gone: nothing in `sandbox/` reads REDIS_URL, POSTGRES_DSN or MINIO_* any more.
 * They were deleted with the credentials they made routable (T043).
 *
 * If in-container code ever needs the platform again, it goes through the agent
 * over the API's authenticated surface — NOT through a credential in the
 * environment of a container running code we did not write.
 */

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

/**
 * Where the in-container agent keeps everything it is allowed to remember.
 *
 * A sibling of the session DB, always: `OPENCODE_DB` is `/app/.opencode/…`, so
 * this is `/app/.opencode/xdg-data`, and `Global.Path.data` inside the harness
 * becomes `/app/.opencode/xdg-data/opencode`. Both are under the one directory
 * that rides the workspace volume, and agent-server.sh already `mkdir -p`s the
 * XDG dirs it is handed.
 *
 * Exported for its test: the whole behaviour is "the answer is under the same
 * directory as the DB", and a wrong answer here is an undo that reports success
 * and restores nothing — a failure with no error anywhere in it.
 */
export function agentDataHome(opencodeDbPath: string): string {
  // A RELATIVE db path falls back rather than being made relative too. XDG_DATA_HOME
  // resolves against the agent's cwd, and `opencode.db/xdg-data` would silently put
  // the undo history somewhere no resume looks — the exact failure this replaces.
  const dir = opencodeDbPath.startsWith('/') ? opencodeDbPath.replace(/\/+[^/]*$/, '') : '';
  return `${dir || '/app/.astra-engine'}/xdg-data`;
}

export class ContainerLauncher {
  /** The host's isolation layers, probed once per process (a layer that could not be asked stays as configured). */
  private isolation: SandboxIsolation | null = null;
  /** `llm_provider_key_in_container` is said once per process, not per launch. */
  private warnedKeyInContainer = false;

  constructor(
    private readonly docker: Dockerode,
    private readonly config: AppConfig,
    private readonly log?: FastifyBaseLogger,
    private readonly isolationProbe: IsolationProbeDeps = hostIsolationProbe(docker),
  ) {}

  /**
   * The isolation layers this host can apply (see sandbox-isolation.ts). Probed
   * once and logged: `sandbox_isolation` at info with what is active, and
   * `sandbox_isolation_layer_unavailable` at error for every configured layer the
   * host lacks, so a host running without gVisor says so on its first launch.
   * A layer the host could not be asked about (/info refused by the socket proxy,
   * the AppArmor list unreadable from inside the API's container) keeps its
   * configured value — create fails loudly if it is really missing, as before —
   * and is named once in `sandbox_isolation_layer_unprobed`. That answer is
   * cached too: re-asking a proxy that refuses /info on every launch only buys
   * one refused call and one log line per launch.
   */
  async resolveIsolation(): Promise<SandboxIsolation> {
    if (this.isolation) return this.isolation;
    const d = this.config.docker;
    const configured: IsolationConfig = {
      gvisorRuntimeName: d.gvisorRuntimeName,
      seccompProfilePath: d.seccompProfilePath,
      apparmorProfileName: d.apparmorProfileName,
    };
    const probed = await probeSandboxIsolation(configured, this.isolationProbe);
    if (probed.unprobed.length > 0) {
      this.log?.warn(
        { unprobed: probed.unprobed, configured },
        `sandbox_isolation_layer_unprobed: ${probed.unprobed.join(', ')}`,
      );
    }
    if (probed.unavailable.length > 0) {
      this.log?.error(
        { unavailable: probed.unavailable, configured, strict: d.isolationStrict },
        `sandbox_isolation_layer_unavailable: ${probed.unavailable.join(', ')}`,
      );
    }
    this.log?.info(
      {
        runtime: probed.gvisorRuntimeName || 'runc',
        seccomp: probed.seccompProfilePath ? 'custom' : 'docker-default',
        apparmor: probed.apparmorProfileName || 'docker-default',
        unprobed: probed.unprobed,
      },
      'sandbox_isolation',
    );
    this.isolation = probed;
    return probed;
  }

  /**
   * Build the dockerode CreateContainerOptions. Exposed for unit-test
   * snapshotting; production callers use `launch()`.
   */
  buildCreateOptions(
    spec: LaunchSpec,
    seccompJson?: string,
    /** What the probe says the host can apply. Omitted = the configured values, unprobed. */
    isolation?: Pick<IsolationConfig, 'gvisorRuntimeName' | 'apparmorProfileName'>,
  ): Dockerode.ContainerCreateOptions {
    const d = this.config.docker;
    const runtimeName = isolation ? isolation.gvisorRuntimeName : d.gvisorRuntimeName;
    const apparmorName = isolation ? isolation.apparmorProfileName : d.apparmorProfileName;

    // SecurityOpt list: no-new-privileges always, seccomp + apparmor only
    // when their profile paths are non-empty.
    // Docker API needs the JSON content inline — callers must pre-read the file.
    const securityOpt: string[] = ['no-new-privileges'];
    if (seccompJson) {
      securityOpt.push(`seccomp=${seccompJson}`);
    }
    if (apparmorName) {
      securityOpt.push(`apparmor=${apparmorName}`);
    }

    const hostConfig: Dockerode.HostConfig = {
      // gVisor runtime — empty string lets Docker use its default. The B8
      // runbook installs runsc and patches /etc/docker/daemon.json so this
      // value resolves; on a host without it launch() passes the PROBED value,
      // which is blank, and logs `sandbox_isolation_layer_unavailable` instead
      // of failing create (unless SANDBOX_ISOLATION_STRICT refuses the launch).
      ...(runtimeName ? { Runtime: runtimeName } : {}),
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
      // A fork bomb or a swap storm is bounded by more than memory: PidsLimit,
      // ulimits, MemorySwap == Memory (container-limits.ts; each tunable, 0
      // disables). A disk fill is NOT bounded: fsize caps one file, not how many,
      // and the workspace volume at /app has no quota (see container-limits.ts).
      ...resolveContainerLimits(d),
      // The agent inherits the container's stdout and runs as the same uid as
      // tenant code, which can therefore write to it through /proc/<pid>/fd/1.
      // dockerd stores that stream on the HOST, uncapped by default and outside
      // the fsize ulimit (dockerd does the writing) — `yes > /proc/.../fd/1`
      // would fill the host disk. Rotate it.
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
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
      // Since T043 nothing in the container dials a platform service, so this
      // no longer decides whether the engine boots. It is kept because
      // host.docker.internal is in the NO_PROXY list and must therefore resolve
      // to something sane, and because pinning it to the sandbox gateway keeps
      // DNS and the egress firewall in agreement. Empty (local dev / no
      // firewall) ⇒ keep Docker's host-gateway.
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
   * Environment variables exposed inside the container.
   *
   * > [!important]
   * > EVERYTHING HERE IS READABLE BY THE USER'S OWN GENERATED CODE. A workspace
   * > container runs a model's output and whatever npm packages it chose; treat
   * > this list as published. It carries identity (which container, which
   * > project), ports, the agent's own provider key, opencode flags and the
   * > proxy — and no platform credential.
   *
   * EGRESS_PROXY also drives the OS-level proxy env so child processes (npm,
   * pip, curl) route through Squid.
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
    ];
    if (spec.projectId) {
      env.push(`PROJECT_ID=${spec.projectId}`);
      // Lock the agent to this workspace. Every workspace shares one bridge,
      // so an agent with no password takes orders from any of them. Derived,
      // not stored: see utils/agent-auth.util.ts. A warm-pool build has no
      // workspace yet and stays open; it holds no tenant data and is replaced
      // (rebindToWorkspace) before one gets it.
      const agentPw = agentPassword(spec.projectId);
      if (agentPw) env.push(`ASTRA_SERVER_PASSWORD=${agentPw}`);
    }

    // REMOVED IN T043 — platform credentials that used to be injected here:
    //
    //   REDIS_URL              Anton's checkpointer.
    //   MINIO_ENDPOINT/_ACCESS_KEY/_SECRET_KEY/_BUCKET
    //                          Anton's publish pipeline. A live object-store
    //                          keypair, in the environment of a container
    //                          running model-authored code.
    //   CORE_SERVICES_URL      the platform callback address.
    //   INTERNAL_TOKEN         }  the SAME shared secret, twice. It authenticates
    //   INTERNAL_SHARED_SECRET }  service-to-service calls; anything holding it
    //                          could impersonate the platform to itself.
    //   EXPO_TOKEN             the Expo account credential. It still reaches the
    //                          APK BUILDER (apk-build.service.ts), which is a
    //                          platform-owned container that genuinely needs it —
    //                          it just has no business in a user workspace.
    //   NGROK_AUTHTOKEN        the ngrok account credential.
    //   EXPO_TUNNEL, PREVIEW_PUBLIC_BASE, PREVIEW_UPSTREAM_HOST
    //                          not secrets, but read by nothing.
    //
    // None of these names appears anywhere under `sandbox/` — the whole set was
    // Anton's, and Anton is gone. They were not "unused but harmless": an
    // unread credential is still an exfiltratable one, and `env` inside a
    // workspace is not a privileged read.

    // THE PROVIDER KEY DOES NOT GO IN. The container gets a token only it can
    // use, under the env name the sealed config tells the harness to read its
    // key from, and the config's base URL is this API's LLM gateway, which holds
    // the real key (services/llm-gateway). Everything in a workspace can read
    // its environment — the user's terminal, their code, an npm postinstall —
    // so the real key in here was the platform's provider account on offer to
    // every tenant (audit 2026-12-28, item 4).
    //
    // With the gateway off, or unusable (no gateway URL set; no secret to mint from; published host
    // ports, where the gateway cannot tell containers apart), the real key is
    // injected as before and one warning says so.
    //
    // `config.openrouter.apiKey/baseUrl` are already resolved to the LIVE ROUTE
    // (app.config.ts), so they are DeepInfra's when that toggle is on.
    const gatewayBase = llmGatewayBase(this.config);
    const gatewayToken = gatewayBase
      ? llmGatewayToken(spec.containerId, this.config.internal.sharedSecret)
      : null;
    const realKey = this.config.openrouter.apiKey;
    const providerKey = realKey ? (gatewayToken ?? realKey) : '';
    if (realKey && !gatewayToken && !this.warnedKeyInContainer) {
      this.warnedKeyInContainer = true;
      this.log?.warn(
        { op: 'llm_provider_key_in_container' },
        'llm_provider_key_in_container: the LLM gateway is off or unusable, so workspace containers hold the real provider key',
      );
    }
    if (providerKey) {
      env.push(`OPENROUTER_API_KEY=${providerKey}`);
    }
    if (this.config.openrouter.baseUrl) {
      env.push(`OPENROUTER_BASE_URL=${this.config.openrouter.baseUrl}`);
    }

    // The sealed config names DEEPINFRA_API_KEY as the env to read on the
    // DeepInfra route, so the key (or token) has to arrive under THAT name; the
    // OPENROUTER_API_KEY above is invisible to it. Pushed only on that route, so
    // the container env is unchanged when the toggle is off.
    if (this.config.llmRoute === 'deepinfra' && providerKey) {
      env.push(`DEEPINFRA_API_KEY=${providerKey}`);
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
      `ASTRA_CONFIG_CONTENT=${buildOpencodeConfigContent({
        model: this.config.agent.model,
        smallModel: this.config.agent.smallModel,
        plannerModel: this.config.agent.plannerModel || undefined,
        llmGatewayBase: gatewayToken && gatewayBase ? gatewayBase : undefined,
      })}`,
      `ASTRA_DB=${this.config.agent.opencodeDb}`,
      // THE UNDO HISTORY GOES ON THE VOLUME TOO.
      //
      // `POST /runs/:id/undo` does not move a file itself — the AGENT owns the
      // history, and it restores from a git repository it keeps at
      // `$XDG_DATA_HOME/opencode/snapshot/<projectId>/<hash(worktree)>` with
      // `--work-tree /app` (now packages/astra/src/snapshot, which keeps its store beside ASTRA_DB).
      // `Global.Path.data` resolves that from `XDG_DATA_HOME`, which
      // agent-server.sh defaults to `$HOME/.local/share` — the container's own
      // writable layer, which a resume does not carry.
      //
      // So undo worked until the workspace was stopped, and then silently did
      // not: resuming claims a FRESH warm container and hydrates /app into it,
      // the snapshot store is left behind on the dead container's layer, and
      // `revert` answers 200 with `files: []`. That is exactly the shape of the
      // defect T099 found from the other end, and the same reasoning that
      // already pinned `OPENCODE_DB` to `/app/.opencode` applies unchanged: the
      // only thing that survives a container is the volume.
      //
      // Derived from `OPENCODE_DB` rather than configured separately, because
      // these two are the same decision — the session and the history it can
      // undo have to live or die together, and a deployment that moved one
      // without the other would resume a session whose undo is empty.
      // agent-server.sh already defaults this var rather than setting it, so an
      // injected value wins and the image needs no rebuild.
      `XDG_DATA_HOME=${agentDataHome(this.config.agent.opencodeDb)}`,
      // The harness (packages/astra) has no model-catalog fetch, no updater and no
      // project-config loading by construction, so the three OPENCODE_DISABLE_*
      // switches that used to sit here have nothing left to switch off.
      ...(this.config.agent.features ? [`ASTRA_FEATURES=${this.config.agent.features}`] : []),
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
        'ASTRA_ENABLE_EXA=true',
        `EXA_API_KEY=${this.config.agent.exaApiKey}`,
      );
    }

    // Build NO_PROXY list for the egress proxy.
    if (d.egressProxyEnforced && d.egressProxy) {
      const noProxyHosts = ['localhost', '127.0.0.1', 'host.docker.internal'];
      // The gateway checks the caller's own address; through Squid every
      // container would arrive as Squid and be refused.
      if (gatewayToken && gatewayBase) noProxyHosts.push(new URL(gatewayBase).hostname);
      env.push(
        `EGRESS_PROXY=${d.egressProxy}`,
        `HTTP_PROXY=${d.egressProxy}`,
        `HTTPS_PROXY=${d.egressProxy}`,
        `NO_PROXY=${noProxyHosts.join(',')}`,
      );
    }

    return env;
  }

  /**
   * Create the container, start it, and return the running container's id
   * and bridge IP. On any failure the partially-created container is
   * force-removed so we never leak resources.
   */
  async launch(spec: LaunchSpec): Promise<LaunchResult> {
    const started = Date.now();
    const strict = this.config.docker.isolationStrict;
    const isolation = await this.resolveIsolation();
    if (isolation.unavailable.length > 0 && strict) {
      throw new AppError(
        `Sandbox isolation layer(s) unavailable on this host: ${isolation.unavailable.join(', ')}; refusing to launch (SANDBOX_ISOLATION_STRICT)`,
        { code: 'SANDBOX_ISOLATION_UNAVAILABLE', statusCode: 503 },
      );
    }
    // The probe already blanked a path that does not exist. This catch is for
    // what it cannot see — the file is there but unreadable, or it vanished
    // since — so that neither turns into an ENOENT/EACCES on every launch.
    let seccompJson: string | undefined;
    if (isolation.seccompProfilePath) {
      try {
        seccompJson = await readFile(isolation.seccompProfilePath, 'utf-8');
      } catch (err) {
        if (strict) {
          throw new AppError(
            `Sandbox seccomp profile unreadable at ${isolation.seccompProfilePath}; refusing to launch (SANDBOX_ISOLATION_STRICT)`,
            { code: 'SANDBOX_ISOLATION_UNAVAILABLE', statusCode: 503 },
          );
        }
        this.log?.error(
          { err, path: isolation.seccompProfilePath },
          'sandbox_isolation_layer_unavailable: seccomp',
        );
      }
    }
    const opts = this.buildCreateOptions(spec, seccompJson, isolation);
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
