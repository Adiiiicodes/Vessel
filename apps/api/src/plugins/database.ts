// PostgreSQL connection pool plugin — exposed via fp() (practice #24)
// Decorates fastify.db — connection pool with health monitoring (practice #51)

import fp from 'fastify-plugin';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/index.js';

const { Pool } = pg;

async function databasePlugin(fastify: FastifyInstance): Promise<void> {
  const pool = new Pool({
    connectionString: config.database.url,
    max: 20, // Maximum connections in pool
    idleTimeoutMillis: 30000, // Close idle clients after 30s
    connectionTimeoutMillis: 5000, // Fail fast if can't connect
  });

  // Verify connection on startup (fail fast)
  try {
    const client = await pool.connect();
    fastify.log.info('Database connection established');
    client.release();
  } catch (err) {
    fastify.log.fatal({ err }, 'Failed to connect to database');
    throw err;
  }

  // Decorate fastify instance
  fastify.decorate('db', pool);

  // Graceful shutdown
  fastify.addHook('onClose', async () => {
    fastify.log.info('Closing database connection pool...');
    await pool.end();
  });
}

export default fp(databasePlugin, {
  name: 'database',
  dependencies: [],
});
