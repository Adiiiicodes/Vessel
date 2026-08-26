// Figma REST client — URL parsing + thin typed wrappers over the Figma API.
//
// Mirrors the github.service fetch approach (global fetch, Bearer token) and
// adds the protections Figma's per-user rate limits demand:
//   - per-user token-bucket throttle (in-memory; capacity 5, ~1 req/s refill)
//   - exponential backoff honoring Retry-After (a single wait is capped at
//     ~30s — when Figma asks for longer we fail with a 429-shaped error so
//     the caller can degrade gracefully instead of stalling the generation)
//   - node-fetch caching keyed by fileKey+ids+depth(+fileVersion when known):
//     Redis (TTL 10 min) when a client is injected, in-memory LRU otherwise.
//
// This module is the REST half of the stable swap boundary — see
// figma-mcp.util.ts for the (empty) future MCP implementation slot.

import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import {
  FigmaInvalidUrlError,
  FigmaRateLimitError,
  FigmaUpstreamError,
} from './figma-errors.js';
import { figmaNodeCacheKey } from '../models/figma-file.model.js';
import type {
  FigmaFileNodesResponse,
  FigmaImageFillsResponse,
  FigmaImagesResponse,
  FigmaMeResponse,
  ParsedFigmaUrl,
} from '../types/figma.types.js';

const DEFAULT_API_BASE = 'https://api.figma.com';

// Throttle: bucket of 5, refilled at 1 token/sec — comfortably under Figma's
// documented per-user limits while still letting a burst of tool calls through.
const BUCKET_CAPACITY = 5;
const BUCKET_REFILL_PER_MS = 1 / 1000;

const MAX_RETRIES = 3;
/** Hard cap for any single backoff/Retry-After wait. */
const MAX_SINGLE_WAIT_MS = 30_000;
/**
 * Per-request fetch timeouts. Undici's defaults allow ~300s stalls; a hung
 * Figma request must instead fail fast so the ingestion path can degrade
 * (warn + continue without the design) well inside the prepare step's
 * 5-minute budget.
 */
const API_FETCH_TIMEOUT_MS = 20_000;
const BINARY_FETCH_TIMEOUT_MS = 30_000;
const CACHE_TTL_SECONDS = 600;
const LRU_MAX_ENTRIES = 50;

/**
 * Figma authenticates OAuth access tokens via `Authorization: Bearer <token>`,
 * but PERSONAL ACCESS TOKENS (the `figd_` prefix) ONLY via the `X-Figma-Token`
 * header — a PAT sent as Bearer returns 403 "Invalid token". Pick the right
 * header from the token shape so both an OAuth connection (production) and an
 * injected PAT (local/testing) work through the same client.
 */
export function figmaAuthHeaders(token: string): Record<string, string> {
  return token.startsWith('figd_')
    ? { 'X-Figma-Token': token }
    : { Authorization: `Bearer ${token}` };
}

// ─── URL parsing ─────────────────────────────────────────────────────────────

/**
 * Parse a Figma frame URL into { fileKey, nodeId } (nodeId in canonical COLON
 * form, e.g. "1:23"). Supported URL shapes:
 *   figma.com/design/<key>/...   figma.com/file/<key>/... (legacy)
 *   figma.com/proto/<key>/...    figma.com/board/<key>/...
 * The node-id query param may be dash form ("1-23") or URL-encoded colon form
 * ("1%3A23") — both normalize to "1:23". A URL without node-id is rejected:
 * the integration needs a SPECIFIC frame, not a whole file.
 */
export function parseFigmaUrl(url: string): ParsedFigmaUrl {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new FigmaInvalidUrlError(
      'Invalid Figma URL — expected figma.com/design|file|proto|board/<key>?node-id=<id>.',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'figma.com' && !host.endsWith('.figma.com')) {
    throw new FigmaInvalidUrlError(
      'Invalid Figma URL — expected a figma.com link.',
    );
  }

  const pathMatch = /^\/(design|file|proto|board)\/([A-Za-z0-9]+)(?:\/|$)/.exec(parsed.pathname);
  if (!pathMatch || !pathMatch[2]) {
    throw new FigmaInvalidUrlError(
      'Invalid Figma URL — expected figma.com/design|file|proto|board/<key>?node-id=<id>.',
    );
  }
  const fileKey = pathMatch[2];

  // URLSearchParams already percent-decodes, so "1%3A23" arrives as "1:23".
  const rawNodeId = parsed.searchParams.get('node-id');
  if (!rawNodeId || rawNodeId.trim() === '') {
    throw new FigmaInvalidUrlError(
      'Figma URL has no node-id — paste a link to a specific frame.',
    );
  }
  const nodeId = rawNodeId.includes(':') ? rawNodeId : rawNodeId.replace(/-/g, ':');

  return { fileKey, nodeId };
}

// ─── Token bucket throttle ───────────────────────────────────────────────────

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

// ─── Client ──────────────────────────────────────────────────────────────────

export interface FigmaClientDeps {
  apiBase?: string | undefined;
  /** Optional Redis for node-fetch caching; in-memory LRU is the fallback. */
  redis?: Redis | null | undefined;
  log?: FastifyBaseLogger | undefined;
  /** Test seams. */
  fetchImpl?: typeof fetch | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
}

export class FigmaClient {
  private readonly apiBase: string;
  private readonly redis: Redis | null;
  private readonly log: FastifyBaseLogger | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly buckets = new Map<string, Bucket>();
  private readonly lru = new Map<string, { expiresAtMs: number; value: string }>();

  constructor(deps: FigmaClientDeps = {}) {
    this.apiBase = (deps.apiBase || DEFAULT_API_BASE).replace(/\/$/, '');
    this.redis = deps.redis ?? null;
    this.log = deps.log;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * GET /v1/files/:key/nodes?ids=...&depth=... — node subtree(s).
   * Cached for ~10 min keyed by fileKey+ids+depth (+fileVersion when the
   * caller already knows one).
   */
  async getFileNodes(
    fileKey: string,
    nodeIds: string[],
    token: string,
    opts: { depth?: number | undefined; userKey?: string | undefined; fileVersion?: string | undefined; geometry?: 'paths' | undefined } = {},
  ): Promise<FigmaFileNodesResponse> {
    const ids = nodeIds.join(',');
    const cacheKey = figmaNodeCacheKey(fileKey, ids, opts.depth, opts.fileVersion) + (opts.geometry ? ':geom' : '');

    const cached = await this.cacheGet(cacheKey);
    if (cached) {
      return JSON.parse(cached) as FigmaFileNodesResponse;
    }

    const params = new URLSearchParams({ ids });
    if (opts.depth !== undefined) params.set('depth', String(opts.depth));
    // geometry=paths yields fillGeometry (vector SVG path data) so logos/icons
    // render as real shapes in the position-faithful page (not flat boxes).
    if (opts.geometry) params.set('geometry', opts.geometry);
    const result = await this.requestJson<FigmaFileNodesResponse>(
      `/v1/files/${encodeURIComponent(fileKey)}/nodes?${params.toString()}`,
      token,
      opts.userKey,
    );

    await this.cacheSet(cacheKey, JSON.stringify(result));
    return result;
  }

  /** GET /v1/images/:key?ids=... — render nodes to PNG/SVG (returns Figma S3 URLs). */
  async renderImages(
    fileKey: string,
    nodeIds: string[],
    token: string,
    opts: { format?: 'png' | 'svg' | undefined; scale?: number | undefined; userKey?: string | undefined } = {},
  ): Promise<FigmaImagesResponse> {
    const params = new URLSearchParams({ ids: nodeIds.join(',') });
    params.set('format', opts.format ?? 'png');
    if (opts.scale !== undefined) params.set('scale', String(opts.scale));
    return this.requestJson<FigmaImagesResponse>(
      `/v1/images/${encodeURIComponent(fileKey)}?${params.toString()}`,
      token,
      opts.userKey,
    );
  }

  /** GET /v1/files/:key/images — imageRef → download URL map for image fills. */
  async getImageFills(
    fileKey: string,
    token: string,
    opts: { userKey?: string | undefined } = {},
  ): Promise<FigmaImageFillsResponse> {
    return this.requestJson<FigmaImageFillsResponse>(
      `/v1/files/${encodeURIComponent(fileKey)}/images`,
      token,
      opts.userKey,
    );
  }

  /** GET /v1/me — the authenticated Figma user (id + handle). */
  async getMe(token: string): Promise<FigmaMeResponse> {
    return this.requestJson<FigmaMeResponse>('/v1/me', token, undefined);
  }

  /**
   * Download a (Figma S3 or other) binary URL into a Buffer. Used for asset
   * re-hosting. `maxBytes` guards against pathological downloads: a declared
   * Content-Length over the cap is rejected before any body bytes are read,
   * and the body is otherwise streamed and aborted the moment the running
   * total exceeds the cap (never buffered wholesale first).
   */
  async downloadBinary(url: string, maxBytes: number): Promise<Buffer> {
    // Figma's S3 image CDN intermittently connect-times-out; without a retry the
    // frame reference render (one large image) fails outright. Retry transient
    // network/5xx failures a couple of times before giving up.
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.downloadBinaryOnce(url, maxBytes);
      } catch (err) {
        lastErr = err;
        const transient =
          err instanceof TypeError ||
          (err as { name?: string })?.name === 'AbortError' ||
          (err as { name?: string })?.name === 'TimeoutError' ||
          (err instanceof FigmaUpstreamError && err.status >= 500);
        if (!transient || attempt === 2) throw err;
        await this.sleep(this.backoffMs(attempt));
      }
    }
    throw lastErr;
  }

  private async downloadBinaryOnce(url: string, maxBytes: number): Promise<Buffer> {
    const res = await this.fetchImpl(url, {
      signal: AbortSignal.timeout(BINARY_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new FigmaUpstreamError(res.status, 'Figma asset download failed');
    }

    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new FigmaUpstreamError(413, `Asset exceeds ${maxBytes} bytes`);
    }

    if (!res.body) {
      // No streamable body (some test doubles) — fall back to arrayBuffer.
      const arr = await res.arrayBuffer();
      if (arr.byteLength > maxBytes) {
        throw new FigmaUpstreamError(413, `Asset exceeds ${maxBytes} bytes`);
      }
      return Buffer.from(arr);
    }

    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new FigmaUpstreamError(413, `Asset exceeds ${maxBytes} bytes`);
        }
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks);
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  private async requestJson<T>(
    path: string,
    token: string,
    userKey: string | undefined,
  ): Promise<T> {
    let lastErr: Error | null = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      await this.acquireToken(userKey ?? 'anonymous');

      let res: Response;
      try {
        res = await this.fetchImpl(`${this.apiBase}${path}`, {
          headers: {
            ...figmaAuthHeaders(token),
            'User-Agent': 'microdolphin-dev',
          },
          signal: AbortSignal.timeout(API_FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        // Network-level failure (including timeout) — retry with backoff like a 5xx.
        lastErr = err as Error;
        if (attempt < MAX_RETRIES) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw new FigmaUpstreamError(0, `Figma request failed: ${lastErr.message}`);
      }

      if (res.ok) {
        return (await res.json()) as T;
      }

      if (res.status === 429 || res.status >= 500) {
        const retryAfterSec = this.parseRetryAfter(res.headers.get('Retry-After'));
        const waitMs = retryAfterSec !== undefined ? retryAfterSec * 1000 : this.backoffMs(attempt);

        // Retry-After beyond our single-wait cap → fail 429-shaped so the
        // caller degrades (continue without the design) instead of stalling.
        if (waitMs > MAX_SINGLE_WAIT_MS) {
          throw new FigmaRateLimitError(retryAfterSec);
        }
        if (attempt < MAX_RETRIES) {
          this.log?.warn(
            { path, status: res.status, attempt, waitMs },
            'figma_request_backoff',
          );
          await this.sleep(waitMs);
          continue;
        }
        if (res.status === 429) throw new FigmaRateLimitError(retryAfterSec);
        throw new FigmaUpstreamError(res.status);
      }

      // Other 4xx — not retryable.
      const body = await res.text().catch(() => '');
      throw new FigmaUpstreamError(res.status, `Figma API error: ${body.slice(0, 200)}`);
    }

    throw lastErr ?? new FigmaUpstreamError(0, 'Figma request failed after retries');
  }

  private parseRetryAfter(header: string | null): number | undefined {
    if (!header) return undefined;
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds;
    const dateMs = Date.parse(header);
    if (!Number.isNaN(dateMs)) return Math.max(0, Math.ceil((dateMs - this.now()) / 1000));
    return undefined;
  }

  private backoffMs(attempt: number): number {
    return Math.min(500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250), MAX_SINGLE_WAIT_MS);
  }

  /** Per-user token bucket. Waits (briefly) when the bucket is empty. */
  private async acquireToken(userKey: string): Promise<void> {
    for (;;) {
      const nowMs = this.now();
      let bucket = this.buckets.get(userKey);
      if (!bucket) {
        bucket = { tokens: BUCKET_CAPACITY, lastRefillMs: nowMs };
        this.buckets.set(userKey, bucket);
      }
      // Refill
      const elapsed = nowMs - bucket.lastRefillMs;
      bucket.tokens = Math.min(BUCKET_CAPACITY, bucket.tokens + elapsed * BUCKET_REFILL_PER_MS);
      bucket.lastRefillMs = nowMs;

      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return;
      }
      const waitMs = Math.ceil((1 - bucket.tokens) / BUCKET_REFILL_PER_MS);
      await this.sleep(Math.min(waitMs, 1_000));
    }
  }

  private async cacheGet(key: string): Promise<string | null> {
    if (this.redis) {
      try {
        return await this.redis.get(key);
      } catch {
        return null; // cache is best-effort
      }
    }
    const entry = this.lru.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs < this.now()) {
      this.lru.delete(key);
      return null;
    }
    // LRU bump: re-insert so iteration order reflects recency.
    this.lru.delete(key);
    this.lru.set(key, entry);
    return entry.value;
  }

  private async cacheSet(key: string, value: string): Promise<void> {
    if (this.redis) {
      try {
        await this.redis.setex(key, CACHE_TTL_SECONDS, value);
      } catch {
        // best-effort
      }
      return;
    }
    this.lru.set(key, { expiresAtMs: this.now() + CACHE_TTL_SECONDS * 1000, value });
    while (this.lru.size > LRU_MAX_ENTRIES) {
      const oldest = this.lru.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.lru.delete(oldest);
    }
  }
}
