// Graceful shutdown handler (practice #83)
// Drains in-flight requests, closes DB pool, Redis, Kafka before exit

import type { FastifyInstance } from 'fastify';

const SHUTDOWN_TIMEOUT_MS = 30_000; // 30 seconds

/**
 * Setup graceful shutdown handlers for SIGTERM and SIGINT.
 * Ensures in-flight requests complete before closing connections.
 */
export function setupGracefulShutdown(app: FastifyInstance): void {
  let isShuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    app.log.info({ signal }, 'Received shutdown signal, starting graceful shutdown...');

    // Set a hard timeout to force exit if graceful shutdown takes too long
    const forceExitTimeout = setTimeout(() => {
      app.log.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);

    try {
      // Close server (stops accepting new connections, waits for in-flight)
      await app.close();
      app.log.info('Server closed successfully');

      clearTimeout(forceExitTimeout);
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Error during graceful shutdown');
      clearTimeout(forceExitTimeout);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });

  // Handle uncaught exceptions
  process.on('uncaughtException', (err) => {
    app.log.fatal({ err }, 'Uncaught exception');
    void shutdown('uncaughtException');
  });

  // Handle unhandled promise rejections
  process.on('unhandledRejection', (reason) => {
    app.log.fatal({ reason }, 'Unhandled promise rejection');
    void shutdown('unhandledRejection');
  });
}
