// MUST STAY THE FIRST IMPORT. It loads server/.env into process.env, and it has
// to happen before any other module is evaluated — a module that reads
// process.env at import time (rather than inside a function) would otherwise see
// nothing. See lib/env.ts for why the file is read at all.
import './lib/env';

import Fastify from 'fastify';
import cors from '@fastify/cors';
import { installProxyDispatcher } from './lib/proxy';
import { registerHealthRoutes } from './routes/health';
import { registerItemRoutes } from './routes/items';

/**
 * Companion API server for the mobile app in the parent folder.
 *
 * - Binds 0.0.0.0:5000 (the platform publishes this as the app's public API
 *   subdomain; the mobile app reaches it via EXPO_PUBLIC_API_URL).
 * - CORS is OPEN on purpose — this API is called from the app running on real
 *   phones and from the web preview, which are different origins.
 * - Register every new route module here (see `registerItemRoutes` for the
 *   pattern). Keep `GET /` answering without the DB so health checks pass.
 */

const PORT = Number(process.env.PORT ?? 5000);
const HOST = '0.0.0.0';

// MUST stay first: global fetch has to go through the egress proxy before any
// Neon/Drizzle query runs, or every DB call times out. See lib/proxy.ts.
installProxyDispatcher();

async function main(): Promise<void> {
  const app = Fastify({ logger: true });

  await app.register(cors, { origin: true, credentials: false });

  await registerHealthRoutes(app);
  await registerItemRoutes(app);

  await app.listen({ port: PORT, host: HOST });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('[mobile-backend] failed to start:', err);
  process.exit(1);
});
