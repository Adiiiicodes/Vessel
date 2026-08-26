// PreviewRegistry — Redis-backed store of running Expo preview targets.
//
// Keyed `preview:target:{projectId}` with a TTL so a target outlives nothing.
// DAX re-registers on every generation (via POST /internal/dax/preview); the
// proxy reads the target to know which upstream port to forward to.

import type { Redis } from 'ioredis';
import type { PreviewTarget } from './preview.types.js';

export class PreviewRegistry {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
  ) {}

  private key(projectId: string): string {
    return `preview:target:${projectId}`;
  }

  /** Upsert a target, refreshing its TTL. */
  async set(target: PreviewTarget): Promise<void> {
    await this.redis.setex(this.key(target.projectId), this.ttlSeconds, JSON.stringify(target));
  }

  /** Read a target, or null when none is registered / it expired. */
  async get(projectId: string): Promise<PreviewTarget | null> {
    const raw = await this.redis.get(this.key(projectId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as PreviewTarget;
    } catch {
      return null;
    }
  }

  /**
   * Refresh the TTL on an existing target (called on live proxy traffic so an
   * actively-used preview never expires mid-session). No-op if the key is gone.
   */
  async touch(projectId: string): Promise<void> {
    await this.redis.expire(this.key(projectId), this.ttlSeconds);
  }

  async delete(projectId: string): Promise<void> {
    await this.redis.del(this.key(projectId));
  }
}
