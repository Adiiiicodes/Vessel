// Prometheus metrics plugin — four golden signals (practice #74)
// Exposes GET /metrics with plain-text Prometheus exposition format.
// Tracks HTTP signals here; domain metrics (projects/containers/etc) are
// declared in their own modules and registered into the global registry
// defined in `./metrics.registry.ts`.
//
// Why the in-house impl: we deliberately avoid a `prom-client` dependency
// to keep the prod bundle small. The serialization format is the standard
// Prometheus text exposition format v0.0.4.

import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import {
  makeCounter,
  makeHistogram,
  registry,
} from './metrics.registry.js';

async function metricsPlugin(fastify: FastifyInstance): Promise<void> {
  const requestsTotal = makeCounter(
    'http_requests_total',
    'Total number of HTTP requests',
    ['method', 'route', 'status_code'],
  );

  const requestDuration = makeHistogram(
    'http_request_duration_ms',
    'HTTP request duration in milliseconds',
    ['method', 'route'],
    [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000],
  );

  let activeConnections = 0;

  fastify.addHook('onRequest', async () => {
    activeConnections += 1;
  });

  fastify.addHook('onResponse', async (request, reply) => {
    activeConnections = Math.max(0, activeConnections - 1);
    const route = request.routeOptions?.url ?? request.url;
    const labels = {
      method: request.method,
      route,
      status_code: String(reply.statusCode),
    };
    requestsTotal.inc(labels);

    const durationMs = reply.elapsedTime;
    requestDuration.observe({ method: request.method, route }, durationMs);
  });

  // Expose metrics endpoint — no auth so Prometheus can scrape without credentials
  // (restrict access via nginx/firewall in production)
  fastify.get('/metrics', async (_request, reply) => {
    const sections: string[] = [];
    for (const entry of registry.entries()) {
      sections.push(entry.serialize());
    }
    sections.push(
      [
        `# HELP active_connections Current number of in-flight HTTP connections`,
        `# TYPE active_connections gauge`,
        `active_connections ${activeConnections}`,
      ].join('\n'),
    );

    return reply.header('Content-Type', 'text/plain; version=0.0.4').send(sections.join('\n\n'));
  });

  fastify.log.info('Metrics endpoint configured at GET /metrics');
}

export default fp(metricsPlugin, {
  name: 'metrics',
  dependencies: [],
});
