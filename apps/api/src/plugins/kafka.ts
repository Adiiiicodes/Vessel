// @ts-nocheck
// ── PAUSED / NOT WIRED — do not remove @ts-nocheck without finishing the below ──
// Orphaned Kafka plugin: it is NOT registered in app.ts, `kafkajs` is intentionally
// not yet a dependency, and it imports pieces that don't exist yet —
//   • services/billing/consumers/billing-events.consumer
//   • services/billing/utils/kafka-publisher.util
//   • config.kafka.* and config.billing.kafka* / redisFallbackPollIntervalMs
// The live generation + billing flow runs on the direct-DB billing
// fallback (see billing.service.ts processMessage), so this is future work. The
// @ts-nocheck keeps `tsc --noEmit` green until then. To resume: add kafkajs, create
// the two files + config sections, register the plugin, then delete this banner.
//
// Kafka plugin — producer + consumer with pino log routing
// Subscribes to code.generated (sandbox pipeline) and billing.events (billing consumer)

import fp from 'fastify-plugin';
import pLimit from 'p-limit';
import { Kafka, logLevel as KafkaLogLevel } from 'kafkajs';
import type { logCreator, LogEntry, logLevel } from 'kafkajs';
import type { FastifyInstance, FastifyBaseLogger } from 'fastify';
import type { CodeGeneratedEvent } from '@vessel/shared';
import { config } from '../config/index.js';
import { BillingEventsConsumer } from '../services/billing/consumers/billing-events.consumer.js';
import { drainRedisFallbackQueue } from '../services/billing/utils/kafka-publisher.util.js';
import { LlmUsageService } from '../services/usage/llm-usage.service.js';

function createPinoLogCreator(log: FastifyBaseLogger): logCreator {
  return (_level: logLevel) =>
    (entry: LogEntry) => {
      const { namespace, level, log: content } = entry;
      const { message, ...rest } = content;
      const label = namespace ? `[kafka:${namespace}]` : '[kafka]';

      switch (level) {
        case KafkaLogLevel.ERROR:
        case KafkaLogLevel.NOTHING:
          log.error(rest, `${label} ${message}`);
          break;
        case KafkaLogLevel.WARN:
          log.warn(rest, `${label} ${message}`);
          break;
        case KafkaLogLevel.INFO:
          log.info(rest, `${label} ${message}`);
          break;
        case KafkaLogLevel.DEBUG:
          log.debug(rest, `${label} ${message}`);
          break;
        default:
          log.info(rest, `${label} ${message}`);
      }
    };
}

async function kafkaPlugin(fastify: FastifyInstance): Promise<void> {
  const kafka = new Kafka({
    clientId: config.kafka.clientId,
    brokers: config.kafka.brokers,
    logCreator: createPinoLogCreator(fastify.log),
  });

  const producer = kafka.producer({ allowAutoTopicCreation: true });
  // Sandbox consumer (code.generated)
  const consumer = kafka.consumer({ groupId: config.kafka.groupId });
  // Billing consumer (billing.events) — separate group for independent scaling
  const billingConsumer = kafka.consumer({
    groupId: config.billing.kafkaBillingGroupId,
  });

  // Ensure all topics exist before subscribing
  const admin = kafka.admin();
  await admin.connect();
  await admin.createTopics({
    waitForLeaders: true,
    topics: [
      { topic: 'code.generated',                     numPartitions: 1,  replicationFactor: 1 },
      { topic: config.billing.kafkaBillingEventsTopic, numPartitions: 12, replicationFactor: 1 },
      { topic: config.billing.kafkaCreditOpsTopic,    numPartitions: 12, replicationFactor: 1 },
      { topic: config.billing.kafkaOverflowTopic,     numPartitions: 6,  replicationFactor: 1 },
      { topic: config.billing.kafkaDeadLetterTopic,   numPartitions: 3,  replicationFactor: 1 },
    ],
  });
  await admin.disconnect();

  await producer.connect();
  fastify.log.info('Kafka producer connected');

  await consumer.connect();
  fastify.log.info('Kafka sandbox consumer connected');

  await billingConsumer.connect();
  fastify.log.info('Kafka billing consumer connected');

  await consumer.subscribe({ topic: 'code.generated', fromBeginning: false });
  fastify.log.info('Kafka consumer subscribed to code.generated');

  await billingConsumer.subscribe({
    topic: config.billing.kafkaBillingEventsTopic,
    fromBeginning: false,
  });
  fastify.log.info(`Kafka billing consumer subscribed to ${config.billing.kafkaBillingEventsTopic}`);

  fastify.decorate('kafka', kafka);
  fastify.decorate('kafkaProducer', producer);
  fastify.decorate('kafkaConsumer', consumer);

  // Fix #1: Concurrency limiter — at most maxConcurrency Docker pipelines run at once.
  // With eachMessage on a single partition, messages are consumed immediately but actual
  // pipeline work is throttled so Docker daemon is never overwhelmed.
  const sandboxLimit = pLimit(config.docker.maxConcurrency);

  // Per-call LLM usage ledger persistence (best-effort; decoupled from the
  // sandbox finalize + billing paths). Idempotent on (generation_id, call_index).
  const llmUsageSvc = new LlmUsageService(fastify.db, fastify.log);

  fastify.log.info(
    { maxConcurrency: config.docker.maxConcurrency },
    'sandbox_concurrency_limiter_initialized',
  );

  // ── Sandbox consumer ────────────────────────────────────────────────────────
  consumer
    .run({
      eachMessage: async ({ message }) => {
        if (!message.value) return;

        let event: CodeGeneratedEvent;
        try {
          event = JSON.parse(message.value.toString()) as CodeGeneratedEvent;
        } catch (err) {
          fastify.log.warn({ err }, 'Failed to parse code.generated message');
          return;
        }

        // Persist the per-call LLM usage ledger (best-effort, idempotent). Anton
        // events carry event.llmUsage.calls; DAX events don't (no-op). Not awaited
        // and never throws, so it can't affect finalization or billing.
        void llmUsageSvc.persistFromEvent(event);

        const pipeline = fastify.sandboxPipeline;
        if (!pipeline) {
          fastify.log.warn({ event }, 'sandboxPipeline not yet initialized — skipping code.generated event');
          return;
        }

        // Route DAX events to the lightweight DAX finalizer (no SSH / no git / no npm).
        // Anton events (source='anton' or absent) use the full SSH-based pipeline.
        if (event.source === 'dax') {
          sandboxLimit(() => pipeline.finalizeAfterDaxGeneration(event)).catch((err: unknown) => {
            fastify.log.error({ err, event }, 'sandboxPipeline.finalizeAfterDaxGeneration threw');
          });
        } else {
          // Fire without awaiting so the consumer moves to the next message immediately.
          // p-limit queues the work and enforces the concurrency cap.
          sandboxLimit(() => pipeline.finalizeAfterGeneration(event)).catch((err: unknown) => {
            fastify.log.error({ err, event }, 'sandboxPipeline.finalizeAfterGeneration threw');
          });
        }
      },
    })
    .catch((err: unknown) => {
      fastify.log.error({ err }, 'Kafka sandbox consumer run error');
    });

  // Periodic container state sync:
  //   1. reconcileContainerStates — corrects Postgres rows whose Docker container was
  //      killed externally (manual stop, OOM, deploy script, etc.) without going through
  //      the normal shutdown path. Runs first so inactivity check sees accurate status.
  //   2. stopInactiveContainers — stops containers idle past inactivityStopMinutes.
  const cleanupIntervalMs = config.docker.cleanupIntervalSeconds * 1000;
  const cleanupInterval = setInterval(() => {
    const containerSvc = fastify.containerService;
    if (!containerSvc) return;
    containerSvc.reconcileContainerStates().catch((err: unknown) => {
      fastify.log.warn({ err }, 'sandbox_reconcile_error');
    });
    containerSvc.stopInactiveContainers().catch((err: unknown) => {
      fastify.log.warn({ err }, 'sandbox_inactivity_stop_error');
    });
    // 3. reapStaleProvisioningContainers — frees containers/ports stranded
    //    'provisioning' by a gen that threw/cancelled/timed-out before finalize.
    containerSvc.reapStaleProvisioningContainers().catch((err: unknown) => {
      fastify.log.warn({ err }, 'sandbox_stale_provisioning_reap_error');
    });
  }, cleanupIntervalMs);

  fastify.log.info(
    { intervalSeconds: config.docker.cleanupIntervalSeconds },
    'sandbox_inactivity_interval_started',
  );

  // ── Billing consumer ────────────────────────────────────────────────────────
  const billingEventsConsumer = new BillingEventsConsumer(
    fastify.db,
    fastify.redis,
    fastify.log,
  );

  billingConsumer
    .run({
      autoCommit: false, // Manual commit for at-least-once guarantee
      eachMessage: async (payload) => {
        await billingEventsConsumer.processMessage(payload);
        // Commit offset only after successful processing
        await billingConsumer.commitOffsets([
          {
            topic: payload.topic,
            partition: payload.partition,
            offset: (BigInt(payload.message.offset) + 1n).toString(),
          },
        ]);
      },
    })
    .catch((err: unknown) => {
      fastify.log.error({ err }, 'Kafka billing consumer run error');
    });

  // ── Redis fallback drain worker ─────────────────────────────────────────────
  const drainInterval = setInterval(() => {
    void drainRedisFallbackQueue({
      producer,
      redis: fastify.redis,
      log: fastify.log,
    }).catch((err: unknown) => {
      fastify.log.warn({ err }, 'redis_fallback_drain_error');
    });
  }, config.billing.redisFallbackPollIntervalMs);

  // Graceful shutdown
  fastify.addHook('onClose', async () => {
    clearInterval(drainInterval);
    clearInterval(cleanupInterval);
    fastify.log.info('Disconnecting Kafka consumers and producer...');
    await billingConsumer.disconnect().catch(() => undefined);
    await consumer.disconnect().catch(() => undefined);
    await producer.disconnect().catch(() => undefined);
  });
}

export default fp(kafkaPlugin, {
  name: 'kafka-plugin',
  // Kafka plugin reads fastify.db (via billingEventsConsumer), fastify.redis,
  // and fastify.sandboxPipeline — all must be registered before kafka.
  dependencies: ['database', 'redis'],
});
