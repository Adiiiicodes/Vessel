// Entry point — starts the Fastify server
// Import tracing first for OpenTelemetry instrumentation (practice #73)

import { buildApp } from './app.js';
import { config } from './config/index.js';
import { setupGracefulShutdown } from './utils/shutdown.js';
import { parseEnv, validateProductionSecrets } from './config/env.js';
import { validatePricingConfig } from './services/billing/utils/cost-pricing.util.js';
import { sweepExpiredQuestionSets } from './services/generation/questions/boot-sweep.js';
import { GenerationEventStore } from './services/generation/utils/generation-event-store.js';
import { validateLlmRouting } from './services/controller/llm-routing.js';

/**
 * Every model ref the LLM route has to be able to serve.
 *
 * Assembled from `config` rather than raw env so it is the same value the rest
 * of the process will use, and named by ENV VAR so the failure message tells an
 * operator which line to edit rather than which field to grep for. Empty values
 * are skipped by the validator (an unset optional model is not a mistake).
 */
function routableModels(): Record<string, string> {
  return {
    // Engine (in-container opencode harness).
    ASTRA_MODEL: config.astra.model,
    ASTRA_SMALL_MODEL: config.astra.smallModel,
    ASTRA_PLANNER_MODEL: config.astra.plannerModel,
    ASTRA_RESEARCH_MODEL: config.astra.researchModel,
    ASTRA_SAFETY_CLASSIFIER_MODEL: config.astra.safetyClassifierModel,
    // Host-side side calls.
    OPENROUTER_MODEL: config.openrouter.model,
    OPENROUTER_CLASSIFIER_MODEL: config.openrouter.classifierModel,
    OPENROUTER_VISION_MODEL: config.openrouter.visionModel,
    OPENROUTER_QUESTIONS_MODEL: config.openrouter.questionsModel,
  };
}

async function main(): Promise<void> {
  // Fail fast on missing production secrets before wiring up any connections.
  // parseEnv() is idempotent — it re-reads process.env which is already loaded.
  validateProductionSecrets(parseEnv());

  // Catch nonsense pricing config (zero credit price, negative margin, etc.)
  // before any deduction request can hit a divide-by-zero.
  validatePricingConfig(config.billing.pricing);

  // WHICH LLM GATEWAY IS LIVE — decided, validated and STATED, here, once.
  //
  // Throws when DEEPINFRA_ENABLED=true and any configured model has no DeepInfra
  // mapping. That is deliberately a refusal to boot: the alternative is a 404 on
  // the first real generation, twenty minutes and one warm container later, with
  // a user watching. A misrouted model is not a degraded mode, it is no mode.
  const routing = validateLlmRouting(routableModels());

  const app = await buildApp();

  // ONE line that answers "which provider is live right now" from `pm2 logs`.
  // Every field is a fact about what will reach the wire — the mapped model ids,
  // not the configured slugs — because the configured slug is precisely what is
  // NOT true on the DeepInfra route. Never logs a key, only whether one exists.
  app.log.info(
    {
      route: routing.route,
      side_call_base_url: routing.sideCallBaseUrl,
      engine_base_url: routing.engineBaseUrl,
      api_key_present: routing.apiKeyPresent,
      build_model: routing.models['ASTRA_MODEL'] ?? null,
      plan_model: routing.models['ASTRA_PLANNER_MODEL'] ?? null,
      small_model: routing.models['ASTRA_SMALL_MODEL'] ?? null,
      side_call_model: routing.models['OPENROUTER_MODEL'] ?? null,
      vision_model: routing.models['OPENROUTER_VISION_MODEL'] ?? null,
      questions_model: routing.models['OPENROUTER_QUESTIONS_MODEL'] ?? null,
      classifier_model: routing.models['OPENROUTER_CLASSIFIER_MODEL'] ?? null,
    },
    'llm_routing',
  );
  if (!routing.apiKeyPresent) {
    // Not fatal — the same posture every other optional integration key has —
    // but it means every LLM call in this process will fail `missing_api_key`,
    // which is worth one loud line rather than N confused ones.
    app.log.warn({ route: routing.route }, 'llm_routing_api_key_missing');
  }

  // Graceful shutdown handling
  setupGracefulShutdown(app);

  try {
    await app.listen({
      port: config.server.port,
      host: config.server.host,
    });

    app.log.info(
      `core-services listening on ${config.server.host}:${config.server.port}`,
    );

    // Start the DAX Expo preview reverse-proxy on its own port. Done HERE (not
    // in buildApp) so tests that build the app never bind this port. No-ops when
    // disabled or when PREVIEW_HOST_SUFFIX is unset. The onClose hook in app.ts
    // stops it during graceful shutdown.
    try {
      await app.previewProxyServer.start();
    } catch (err) {
      // A failed preview-proxy bind must not take down the API — previews just
      // won't be reachable until the port conflict is resolved.
      app.log.error({ err }, 'preview_proxy_start_failed');
    }

    // Astra clarifying questions — CONTRACT.md's on-boot sweep: resolve (as
    // timeout) any pending question sets whose 5-minute deadline passed while
    // this process was down (deploy/crash mid-wait). Best-effort; must never
    // block or fail startup.
    try {
      const result = await sweepExpiredQuestionSets({
        redis: app.redis,
        eventStore: new GenerationEventStore(app.db, app.log),
        log: app.log,
      });
      if (result.candidates > 0) {
        app.log.info(result, 'astra_questions_boot_sweep');
      }
    } catch (err) {
      app.log.warn({ err }, 'astra_questions_boot_sweep_failed');
    }

    // Signal PM2 that the process is ready to receive traffic.
    // PM2 uses this when wait_ready: true is set in ecosystem.config.cjs,
    // which enables zero-downtime rolling restarts via `pm2 reload`.
    if (process.send) {
      process.send('ready');
    }
  } catch (err) {
    app.log.fatal({ err }, 'Failed to start server');
    process.exit(1);
  }
}

void main();
