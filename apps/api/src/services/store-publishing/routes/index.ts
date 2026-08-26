// Store publishing routes barrel.
//
// Self-guarding, like the admin panel: with STORE_PUBLISHING_ENABLED=false this
// registers NOTHING, so every path 404s rather than 403ing. A feature that is off
// should be invisible, not merely refused.
//
// Wire into src/app.ts alongside the other domain registrations:
//   await app.register(registerStorePublishingRoutes);

import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { ApkStorage } from '../../apk/apk-storage.js';
import { StorePublishingRepository } from '../store-publishing.repository.js';
import { StorePublishingService } from '../store-publishing.service.js';
import { loadStorePublishingConfig } from '../store-publishing.types.js';
import { storeAccountRoutes, storeProjectRoutes } from './store-publishing.routes.js';

async function storePublishingPlugin(fastify: FastifyInstance): Promise<void> {
  const config = loadStorePublishingConfig();
  if (!config.enabled) {
    fastify.log.info('store_publishing_disabled');
    return;
  }

  // Fail loudly at boot, not at the first user's upload. A missing encryption key
  // means credentials would be unstorable — better to make that obvious now.
  if (!config.credentialsEncryptionKey || !config.signingEncryptionKey) {
    fastify.log.error(
      'store_publishing_missing_encryption_keys — set STORE_SIGNING_ENCRYPTION_KEY and ' +
        'STORE_CREDENTIALS_ENCRYPTION_KEY (or GITHUB_TOKEN_ENCRYPTION_KEY as a fallback). ' +
        'Store publishing routes are NOT registered.',
    );
    return;
  }

  const storage = new ApkStorage(fastify.s3, fastify.minioS3, fastify.config);
  const repo = new StorePublishingRepository(fastify.db);
  const service = new StorePublishingService(
    fastify.docker,
    storage,
    repo,
    fastify.db,
    fastify.redis,
    config,
    fastify.log,
  );

  // Expose the service so the scheduler can drive the review poller without
  // rebuilding the whole dependency graph.
  fastify.decorate('storePublishing', service);

  // Best-effort startup reconcile: fail submissions stranded by a restart so the
  // FE stops polling them forever.
  void service.reconcileStuckSubmissions().catch((err: unknown) => {
    fastify.log.warn({ err }, 'store_reconcile_stuck_failed');
  });

  await fastify.register(
    (instance, _opts, done) => {
      storeAccountRoutes(instance, service);
      done();
    },
    { prefix: '/store' },
  );

  await fastify.register(
    (instance, _opts, done) => {
      storeProjectRoutes(instance, service);
      done();
    },
    { prefix: '/projects' },
  );
}

export const registerStorePublishingRoutes = fp(storePublishingPlugin, {
  name: 'store-publishing',
  dependencies: ['database', 'redis', 'plan-feature'],
});

declare module 'fastify' {
  interface FastifyInstance {
    storePublishing?: StorePublishingService;
  }
}
