import type { FastifyInstance } from 'fastify';
import { desc } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db';
import { items } from '../db/schema';

/**
 * Example CRUD resource — shows the request-time `getDb()` pattern and zod
 * validation. Replace `items` with the resources your app actually needs; add
 * more route files under `src/routes/` and register them in `src/index.ts`.
 */

const createItemSchema = z.object({
  title: z.string().min(1).max(200),
});

export async function registerItemRoutes(app: FastifyInstance): Promise<void> {
  app.get('/items', async () => {
    const db = getDb();
    const rows = await db.select().from(items).orderBy(desc(items.createdAt));
    return { items: rows };
  });

  app.post('/items', async (req, reply) => {
    const parsed = createItemSchema.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: 'Invalid input', details: parsed.error.flatten() };
    }
    const db = getDb();
    const [row] = await db.insert(items).values({ title: parsed.data.title }).returning();
    reply.code(201);
    return { item: row };
  });
}
