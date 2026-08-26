// StatusService — owns the check registry, the background poller, and the
// Redis-backed snapshot cache.
//
// Design (per product decision): a single poller runs every 15s, executes all
// checks, and writes one JSON snapshot to Redis. Public routes read ONLY from
// Redis — they never trigger live checks on the request path (cold start is the
// one exception, so the very first request after boot still gets an answer).

import type { FastifyInstance } from 'fastify';
import { config } from '../../config/index.js';
import { getChecks } from './status.checks.js';
import type { Component, ComponentStatus, StatusSnapshot } from './types/status.dto.js';

/** Redis key holding the latest serialized snapshot. */
const CACHE_KEY = 'status:snapshot';
/** TTL > poll interval so a single missed poll doesn't blank the page. */
const CACHE_TTL_SECONDS = 60;
/** How often the poller refreshes the snapshot. */
const POLL_INTERVAL_MS = 15_000;
/** Hard per-check deadline — one hung dependency can't stall a refresh. */
const CHECK_DEADLINE_MS = 3000;

const VERSION = process.env.npm_package_version ?? '0.0.1';

export class StatusService {
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly fastify: FastifyInstance) {}

  /** Start the background poller. No-op under tests (keeps them offline/fast). */
  startPoller(): void {
    if (config.server.env === 'test') return;
    // Warm the cache immediately so the first request isn't a cold miss.
    void this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, POLL_INTERVAL_MS);
    // Don't keep the event loop alive solely for the poller.
    this.timer.unref?.();
    this.fastify.addHook('onClose', async () => {
      if (this.timer) clearInterval(this.timer);
    });
  }

  /** Run every check, build a snapshot, persist it to Redis, return it. */
  async refresh(): Promise<StatusSnapshot> {
    const checks = getChecks();
    const components = await Promise.all(
      checks.map(async (check): Promise<Component> => {
        const start = Date.now();
        try {
          const outcome = await Promise.race([
            check.run(this.fastify),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('check timeout')), CHECK_DEADLINE_MS),
            ),
          ]);
          return {
            key: check.key,
            label: check.label,
            group: check.group,
            critical: check.critical,
            status: outcome.status,
            latencyMs: Date.now() - start,
            ...(outcome.detail ? { detail: outcome.detail } : {}),
          };
        } catch (err) {
          this.fastify.log.warn({ err, check: check.key }, 'status_check_failed');
          return {
            key: check.key,
            label: check.label,
            group: check.group,
            critical: check.critical,
            // A failed critical check is an outage; a failed integration is degraded.
            status: check.critical ? 'major_outage' : 'degraded',
            latencyMs: Date.now() - start,
          };
        }
      }),
    );

    const snapshot: StatusSnapshot = {
      overall: computeOverall(components),
      uptimeSeconds: Math.floor(process.uptime()),
      version: VERSION,
      checkedAt: new Date().toISOString(),
      components,
      groups: {
        infra: rollup(components.filter((c) => c.group === 'infra')),
        integrations: rollup(components.filter((c) => c.group === 'integrations')),
      },
    };

    try {
      await this.fastify.redis.set(CACHE_KEY, JSON.stringify(snapshot), 'EX', CACHE_TTL_SECONDS);
    } catch (err) {
      // Redis being down is itself reflected in the snapshot; just log here.
      this.fastify.log.warn({ err }, 'status_cache_write_failed');
    }

    return snapshot;
  }

  /** Read the latest snapshot from Redis. Null on miss or Redis error. */
  async getCached(): Promise<StatusSnapshot | null> {
    try {
      const raw = await this.fastify.redis.get(CACHE_KEY);
      return raw ? (JSON.parse(raw) as StatusSnapshot) : null;
    } catch (err) {
      this.fastify.log.warn({ err }, 'status_cache_read_failed');
      return null;
    }
  }

  /** Route entry point — Redis first, live refresh only as a cold-start fallback. */
  async getSnapshot(): Promise<StatusSnapshot> {
    return (await this.getCached()) ?? (await this.refresh());
  }
}

function rank(status: ComponentStatus): number {
  return status === 'major_outage' ? 2 : status === 'degraded' ? 1 : 0;
}

/** Worst-of rollup across a set of components. */
function rollup(components: Component[]): ComponentStatus {
  return components.reduce<ComponentStatus>(
    (worst, c) => (rank(c.status) > rank(worst) ? c.status : worst),
    'operational',
  );
}

/** Any critical outage ⇒ major_outage; any other non-operational ⇒ degraded. */
function computeOverall(components: Component[]): ComponentStatus {
  if (components.some((c) => c.critical && c.status === 'major_outage')) return 'major_outage';
  if (components.some((c) => c.status !== 'operational')) return 'degraded';
  return 'operational';
}
