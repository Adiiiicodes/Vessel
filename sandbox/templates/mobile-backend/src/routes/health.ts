import type { FastifyInstance } from 'fastify';

/**
 * Liveness routes. `GET /` is what the platform polls to decide the backend is
 * up — it must always answer 200 WITHOUT touching the database (the DB may not
 * be reachable yet, and that must not fail the health check).
 */
export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', async () => ({ ok: true, service: 'mobile-backend' }));
  app.get('/health', async () => ({ ok: true }));
}
