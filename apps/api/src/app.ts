// Fastify application builder (practice #23)
// Registers plugins, domain modules, and hooks
// Encapsulated plugin architecture — domain modules scoped by prefix

import Fastify, { type FastifyInstance } from 'fastify';
import { loggerConfig } from './utils/logger.js';
import { config } from './config/index.js';
import { configureAgentAuth } from './utils/agent-auth.util.js';

// Plugins
import databasePlugin from './plugins/database.js';
import redisPlugin from './plugins/redis.js';
import authPlugin from './plugins/auth.js';
import planFeaturePlugin from './plugins/plan-feature.js';
import routeGuardPlugin from './plugins/route-guard.js';
import { agentLlmGatewayRoutes } from './services/llm-gateway/llm-gateway.routes.js';
import errorHandlerPlugin from './plugins/error-handler.js';
import healthPlugin from './plugins/health.js';
import corsPlugin from './plugins/cors.js';
import csrfGuardPlugin from './plugins/csrf-guard.js';
import helmetPlugin from './plugins/helmet.js';
import rateLimitPlugin from './plugins/rate-limit.js';
import metricsPlugin from './plugins/metrics.js';
import supabasePlugin from './plugins/supabase.js';
import dockerPlugin from './plugins/docker.js';
import schedulerPlugin from './plugins/scheduler.js';
import websocketPlugin from '@fastify/websocket';
import cookiePlugin from '@fastify/cookie';

// Routes
// NOTE: there is no registerAuthRoutes. /auth/* belongs to the Go auth service
// (apps/auth) since M2 and the edge routes it there; this process only VERIFIES
// the tokens it mints (plugins/auth.ts).
import { registerUserRoutes } from './services/user/routes/index.js';
import { registerGenerationRoutes } from './services/generation/routes/index.js';
import { registerSandboxRoutes } from './services/sandbox/routes/index.js';
import { registerPreviewRoutes } from './services/preview/routes/index.js';
import { registerBillingRoutes } from './services/billing/routes/index.js';
import { registerUsageRoutes } from './services/usage/routes/index.js';
import { registerGitHubRoutes } from './services/github/routes/index.js';
import { registerScmRoutes } from './services/scm/routes/index.js';
import { registerFigmaRoutes } from './services/figma/routes/index.js';
import { registerProjectRoutes } from './services/project/routes/index.js';
import { registerApkBuildRoutes } from './services/apk/routes/index.js';
import { registerDbViewerRoutes } from './services/dbviewer/routes/index.js';
import { registerStatusRoutes } from './services/status/routes/index.js';
import { registerDevRoutes } from './services/dev/index.js';
import { registerWorkspaceRoutes } from './services/workspace/routes/index.js';
import { registerAssistRoutes } from './services/assist/routes/index.js';
import { registerTeamRoutes } from './services/team/routes/index.js';

// Sandbox services
import { StorageService } from './services/sandbox/storage.service.js';
import { ContainerService, WarmContainerPool } from './services/sandbox/container.service.js';
import { FilesService } from './services/sandbox/files.service.js';
import { SandboxPipelineService } from './services/sandbox/pipeline.service.js';
import { ResumeService } from './services/sandbox/resume.service.js';
import { ReadinessService } from './services/sandbox/readiness.service.js';
import { FigmaService } from './services/figma/figma.service.js';
import { AttachmentService } from './services/generation/attachment.service.js';
import { ProjectsRepository } from './services/project/project.repository.js';
import { LlmUsageRepository } from './services/usage/llm-usage.repository.js';
import { PartialGenRepository } from './services/generation/partial-gen.repository.js';
import { PartialGenService } from './services/generation/partial-gen.service.js';
import { BillingService } from './services/billing/billing.service.js';
import { GitHubService } from './services/github/github.service.js';
import { PreviewRegistry } from './services/preview/preview.registry.js';
import { PreviewProxyServer, createPreviewHealer } from './services/preview/preview-proxy.server.js';

export async function buildApp(): Promise<FastifyInstance> {
  // Before anything can launch a container or call an agent: the per-workspace
  // agent password is derived from this secret (utils/agent-auth.util.ts).
  configureAgentAuth(config.internal.sharedSecret);
  const app = Fastify({
    logger: loggerConfig,
    trustProxy: config.server.proxyHops,
    requestIdHeader: 'x-request-id',
    requestIdLogLabel: 'requestId',
  });

  // Decorate with config for easy access
  app.decorate('config', config);

  // --- Core Plugins (order matters) ---
  await app.register(errorHandlerPlugin);
  // Security headers + CORS run on every request before routing
  await app.register(helmetPlugin);
  await app.register(corsPlugin);
  // CSRF defense-in-depth (BE-9): Origin / Sec-Fetch-Site check on the
  // cookie-bearing, state-changing surface. Runs after CORS, before routing.
  await app.register(csrfGuardPlugin);
  await app.register(databasePlugin);
  await app.register(redisPlugin);
  // Rate limiting depends on redis being available
  await app.register(rateLimitPlugin);
  await app.register(authPlugin);
  // Deny-by-default authorization (BE-4): a global onRequest guard that requires
  // a valid Bearer on every route except an explicit public/self-auth allow-list.
  // Registered after authPlugin (it depends on fastify.authenticate) and before
  // the domain routes so its onRequest hook applies to all of them.
  await app.register(routeGuardPlugin);
  // Plan-tier authorization (`fastify.requirePlanFeature`). Authorization only —
  // it assumes authentication already ran, which the guard above guarantees.
  await app.register(planFeaturePlugin);
  await app.register(healthPlugin);
  await app.register(metricsPlugin);

  // --- Infrastructure Plugins ---
  await app.register(cookiePlugin);
  await app.register(websocketPlugin);
  await app.register(supabasePlugin);
  await app.register(dockerPlugin);

  // --- Sandbox Services (after s3, docker, redis are decorated) ---
  const storageService = new StorageService(app.s3, app.minioS3, config);
  const containerService = new ContainerService(app.docker, app.redis, config, app.db, app.log);
  const filesService = new FilesService(app.docker, app.log);

  // Warm container pool — all workers initialize but a Redis lock inside reconcilePool
  // ensures only one worker builds containers at a time (no 5× over-building).
  const warmPool = new WarmContainerPool(app.docker, app.redis, config, containerService, app.log, app.db);
  await warmPool.initialize();
  app.addHook('onClose', async () => {
    warmPool.destroy();
    containerService.stopProcessWatchdog();
  });

  // Figma ingestion/staging service — wired into the pipeline so generations
  // with a figma_url get /app/.figma/figma-context.json staged pre-exec.
  const figmaService = new FigmaService(
    app.db,
    app.redis,
    config,
    app.log,
    storageService,
    app.docker,
  );

  // Projects repo — gives the pipeline the project's `engine` column so it can
  // pick the output-dir layout (single vs dual web+mobile) and persist the
  // resulting engine after a run.
  const projectsRepository = new ProjectsRepository(app.db);

  // Image attachment upload/resolve/staging (BACKEND.md entry 8 / UX-AUDIT
  // P0-7) — wired into the pipeline the same way figmaService is, so
  // generations with attachment_ids get /app/.attachments/<id>.<ext> staged
  // pre-exec.
  const attachmentService = new AttachmentService(app.db, storageService, app.docker, app.log);

  // Per-call LLM usage ledger — the pipeline writes each Astra turn's per-call
  // token/cost rows here so the usage surface is
  // populated (Anton used to ship these on code.generated; Astra meters them).
  const llmUsageRepository = new LlmUsageRepository(app.db);

  const sandboxPipeline = new SandboxPipelineService(
    storageService,
    containerService,
    app.redis,
    config,
    app.log,
    warmPool,
    figmaService,
    projectsRepository,
    attachmentService,
    llmUsageRepository,
  );

  // B3 — Anton HTTP client factory + B4 — ResumeService (advisory-locked).
  // B9 — auth mode (shared-secret header vs mTLS) is selected inside the
  // factory via buildInternalDispatcher; we pass the whole docker config so it
  // can read both INTERNAL_SHARED_SECRET and INTERNAL_MTLS_* on demand.
  // Constructed BEFORE ResumeService: resume re-registers the preview target
  // (P3), so the registry has to exist by the time the service is built.
  const previewRegistry = new PreviewRegistry(app.redis, config.preview.targetTtlS);
  const resumeService = new ResumeService({
    db: app.db,
    containerService,
    warmPool,
    pipeline: sandboxPipeline,
    // P3 — Resume re-registers the preview target so a recycled/expired entry
    // stops leaving a healthy preview answering 503 not_registered.
    // The LOCAL const, not `app.previewRegistry`: the decorator is only added at the
    // bottom of this function, so reading it off the instance here yields undefined
    // and silently disables the re-registration entirely.
    previewRegistry,
    log: app.log,
  });
  const readinessService = new ReadinessService({
    redis: app.redis,
    containerService,
    log: app.log,
  });

  // DAX Expo preview — Redis-backed target registry + dedicated reverse-proxy
  // server. The registry is usable immediately (routes register targets); the
  // proxy server is decorated here but STARTED in server.ts so buildApp() stays
  // side-effect-free for tests (it must not bind the proxy port).
  // Pass containerService so the proxy can serve the in-app WEB preview (Anton
  // Next/Vite) under the same wildcard as Expo — it synthesizes a target from
  // the container's live Redis state when no DAX Expo target is registered.
  // Debounced self-heal: when the preview iframe hits an unreachable dev server,
  // the proxy serves a self-refreshing interstitial AND (once per window) kicks a
  // resume, so a transient dev-server crash recovers without a manual refresh.
  const previewHealer = createPreviewHealer({
    redis: app.redis,
    resume: (projectId) => resumeService.resume(projectId),
    log: app.log,
  });
  const previewProxyServer = new PreviewProxyServer(
    previewRegistry,
    config,
    app.log,
    containerService,
    previewHealer,
  );

  // Partial App Generation — session orchestrator over its own repository.
  // pipeline + github are wired (github resolves the installation token for the
  // clone); billing drives the confirm-gate preflight (estimate + 402);
  // projects flips the owning project row out of 'generating' when a
  // convert/extend run ends, the same way the composer path does.
  const partialGenService = new PartialGenService(
    new PartialGenRepository(app.db),
    {
      pipeline: sandboxPipeline,
      github: new GitHubService(app.db, app.redis, config, app.log),
      billing: new BillingService(app.db, app.log, app.redis),
      projects: projectsRepository,
      log: app.log,
      // Attributes the convert-mode ConversionSpec brief extraction (analyze())
      // to the ledger — reuses the same instance the pipeline writes its own
      // per-call rows through.
      llmUsage: llmUsageRepository,
    },
  );

  app.decorate('storageService', storageService);
  app.decorate('containerService', containerService);
  containerService.startProcessWatchdog();
  app.decorate('filesService', filesService);
  app.decorate('warmPool', warmPool);
  app.decorate('sandboxPipeline', sandboxPipeline);
  app.decorate('resumeService', resumeService);
  app.decorate('readinessService', readinessService);
  app.decorate('previewRegistry', previewRegistry);
  app.decorate('previewProxyServer', previewProxyServer);
  app.decorate('partialGenService', partialGenService);
  app.decorate('attachmentService', attachmentService);

  app.addHook('onClose', async () => {
    await previewProxyServer.stop();
  });

  await app.register(schedulerPlugin);

  // --- Domain Routes ---
  // Note: src/services/{commerce,google-oauth,render,subscription} each contain
  // a routes/ module that is intentionally NOT registered here (dead/unwired
  // surface — verified via grep that nothing imports them outside their own
  // directory). src/services/{neon,ingestion} are libraries (no routes/ dir),
  // not route modules, so they're not expected to appear in this list either.
  await app.register(registerUserRoutes);
  await app.register(registerGenerationRoutes);
  // DEV-ONLY (T045). Unauthenticated, and it creates real containers — the
  // NODE_ENV gate is the only thing keeping it out of production, so it is
  // written as an explicit allow rather than a `!== 'production'` deny.
  if (config.server.env === 'development' || config.server.env === 'test') {
    await app.register(registerDevRoutes);
    app.log.warn('dev_routes_registered');
  }
  await app.register(registerWorkspaceRoutes);
  // T075 — /internal/assist/*, the hub's metered assistant surface. Internal
  // only: the editor reaches it through the hub, never directly.
  await app.register(registerAssistRoutes);
  // /internal/agent-llm/* — the model gateway workspace containers call with a
  // per-container token, so the provider key never enters one.
  await app.register(agentLlmGatewayRoutes);
  await app.register(registerTeamRoutes);
  await app.register(registerSandboxRoutes);
  await app.register(registerPreviewRoutes);
  await app.register(registerBillingRoutes);
  await app.register(registerUsageRoutes);
  await app.register(registerGitHubRoutes);
  // Source control (T109). `/workspaces/:id/scm*` for the browser and
  // `/internal/workspaces/:id/scm/push` for the realtime hub — one service, one
  // ownership rule, and the pre-push secret scan in front of both.
  await app.register(registerScmRoutes);
  await app.register(registerFigmaRoutes);
  await app.register(registerProjectRoutes);
  // On-demand APK build (mobile projects) — dedicated build worker + MinIO delivery.
  await app.register(registerApkBuildRoutes);
  // Live Database tab — owner-scoped read/edit of each app's own Neon branch.
  await app.register(registerDbViewerRoutes);
  // Public status page — poller writes snapshots to Redis; routes read from it.
  await app.register(registerStatusRoutes);
  // Lab routes — test-mode only; the plugin self-guards with 404 in production.

  return app;
}
