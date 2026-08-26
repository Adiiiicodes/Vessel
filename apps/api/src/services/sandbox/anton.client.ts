// Phase B3 — Typed HTTP client for the Anton internal API.
// Phase B9 — auth swapped behind `internal-http.util.ts` so the same client
// covers both V1 (shared-secret header) and V2 (mTLS) modes.
//
// Contract: backendV2/CONTRACTS/anton-internal-api.md
//
// Implementation notes:
//   - Uses Node-builtin `undici` for keepalive connection pooling. One
//     `undici.Pool` per container, indexed by bridge IP + port. Origin is
//     http:// in V1 mode, https:// when mTLS is on — `buildAntonDispatcher`
//     owns that decision.
//   - 5xx responses throw AppError(ANTON_5XX); 4xx throws AppError with the
//     contract code. Callers implement retry.

import { request as undiciRequest, type Dispatcher } from 'undici';
import { AppError } from '@vessel/shared';
import type { FastifyBaseLogger } from 'fastify';
import {
  ANTON_API_VERSION,
  HEADER_API_VERSION,
  type CancelRequest,
  type CancelResponse,
  type GenerateRequest,
  type GenerateResponse,
  type HealthResponse,
  type ShutdownResponse,
  type SnapshotRestoreRequest,
  type SnapshotRestoreResponse,
  type SnapshotSaveRequest,
  type SnapshotSaveResponse,
  type StatusResponse,
} from './anton.types.js';
import {
  buildAntonDispatcher,
  type DispatcherBundle,
  type InternalAuthConfig,
} from '../../utils/internal-http.util.js';

/**
 * Anton's fixed in-container API port. Anton itself no longer runs anywhere
 * (its container image was deleted in the Astra migration, P4) — this
 * constant only remains as the last known value for the few call sites
 * (readiness/resume health polling, the container-aware web refine flow)
 * that still address it and haven't been ported to Astra yet.
 */
export const ANTON_PORT = 8000;

export interface AntonClientOptions {
  bridgeIp: string;
  port?: number | undefined;                 // defaults to the Anton API port (8000)
  authConfig: InternalAuthConfig;
  log?: FastifyBaseLogger | undefined;
  // Injection seam for tests — supply a custom dispatcher (e.g. MockAgent).
  dispatcher?: Dispatcher | undefined;
  // Per-request timeout (ms). Default: 30s.
  timeoutMs?: number | undefined;
}

// Anton's in-container HTTP API bound ANTON_PORT (8000). The old default of
// 3000 is the Next.js dev-server/preview port — pointing the API client there
// made every factory-built client (resume waitForHealthy, ReadinessService,
// snapshotRestore) poll a dead port and time out after 240s (READINESS_TIMEOUT).
const DEFAULT_PORT = ANTON_PORT;
const DEFAULT_TIMEOUT_MS = 30_000;

export class AntonClient {
  private readonly bundle: DispatcherBundle;
  private readonly log?: FastifyBaseLogger | undefined;
  private readonly timeoutMs: number;

  constructor(opts: AntonClientOptions) {
    const port = opts.port ?? DEFAULT_PORT;
    this.bundle = buildAntonDispatcher({
      bridgeIp: opts.bridgeIp,
      port,
      config: opts.authConfig,
      ...(opts.dispatcher ? { dispatcherOverride: opts.dispatcher } : {}),
    });
    this.log = opts.log;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Closes the underlying connection pool. Called when the container is destroyed. */
  async close(): Promise<void> {
    await this.bundle.close();
  }

  async health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('GET', '/health');
  }

  async generate(req: GenerateRequest): Promise<GenerateResponse> {
    return this.request<GenerateResponse>('POST', '/generate', req, [202]);
  }

  async cancel(req: CancelRequest): Promise<CancelResponse> {
    return this.request<CancelResponse>('POST', '/cancel', req);
  }

  async status(generationId: string): Promise<StatusResponse> {
    return this.request<StatusResponse>('GET', `/status?generation_id=${encodeURIComponent(generationId)}`);
  }

  async shutdown(): Promise<ShutdownResponse> {
    return this.request<ShutdownResponse>('POST', '/shutdown');
  }

  async snapshotSave(req: SnapshotSaveRequest): Promise<SnapshotSaveResponse> {
    return this.request<SnapshotSaveResponse>('POST', '/snapshot/save', req);
  }

  async snapshotRestore(req: SnapshotRestoreRequest): Promise<SnapshotRestoreResponse> {
    return this.request<SnapshotRestoreResponse>('POST', '/snapshot/restore', req);
  }

  /**
   * Internal request helper. Builds headers, body, parses response, and
   * maps status codes to AppError contract codes.
   */
  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    expectedStatuses: number[] = [200],
  ): Promise<T> {
    const started = Date.now();
    const headers: Record<string, string> = {
      [HEADER_API_VERSION]: ANTON_API_VERSION,
      ...this.bundle.headers,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';

    let response: Awaited<ReturnType<typeof undiciRequest>>;
    try {
      response = await undiciRequest(`${this.bundle.origin}${path}`, {
        method: method as Dispatcher.HttpMethod,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        headersTimeout: this.timeoutMs,
        bodyTimeout: this.timeoutMs,
        dispatcher: this.bundle.dispatcher,
      });
    } catch (err) {
      this.log?.error({ err, op: 'anton.request', method, path }, 'anton_request_network_error');
      throw new AppError('Anton HTTP transport failure', {
        code: 'ANTON_TRANSPORT_FAILURE',
        statusCode: 502,
      });
    }

    const text = await response.body.text();
    const durationMs = Date.now() - started;

    if (!expectedStatuses.includes(response.statusCode)) {
      const code = mapStatusToCode(response.statusCode);
      const message = parseErrorMessage(text) ?? `Anton ${method} ${path} -> ${response.statusCode}`;
      this.log?.warn(
        { op: 'anton.request', method, path, status: response.statusCode, durationMs, message },
        'anton_request_unexpected_status',
      );
      throw new AppError(message, {
        code,
        statusCode: response.statusCode >= 500 ? 502 : response.statusCode,
      });
    }

    this.log?.debug(
      { op: 'anton.request', method, path, status: response.statusCode, durationMs },
      'anton_request_ok',
    );

    if (text.length === 0) return undefined as unknown as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new AppError('Anton returned non-JSON body', {
        code: 'ANTON_BAD_RESPONSE',
        statusCode: 502,
      });
    }
  }
}

function mapStatusToCode(status: number): string {
  if (status === 401) return 'UNAUTHORIZED_INTERNAL';
  if (status === 404) return 'GENERATION_NOT_FOUND';
  if (status === 409) return 'GENERATION_ALREADY_COMPLETE';
  if (status === 426) return 'VERSION_MISMATCH';
  if (status >= 500) return 'ANTON_5XX';
  return 'ANTON_4XX';
}

function parseErrorMessage(text: string): string | null {
  if (!text) return null;
  try {
    const obj = JSON.parse(text) as { error?: { message?: string } };
    return obj.error?.message ?? null;
  } catch {
    return null;
  }
}

// ── Factory: one client per containerId, keyed for pool reuse ──────────────

export interface AntonClientFactoryDeps {
  authConfig: InternalAuthConfig;
  log?: FastifyBaseLogger | undefined;
}

export class AntonClientFactory {
  private readonly cache = new Map<string, AntonClient>();

  constructor(private readonly deps: AntonClientFactoryDeps) {}

  getOrCreate(containerId: string, bridgeIp: string): AntonClient {
    let client = this.cache.get(containerId);
    if (!client) {
      client = new AntonClient({
        bridgeIp,
        authConfig: this.deps.authConfig,
        log: this.deps.log,
      });
      this.cache.set(containerId, client);
    }
    return client;
  }

  async release(containerId: string): Promise<void> {
    const client = this.cache.get(containerId);
    if (client) {
      this.cache.delete(containerId);
      await client.close();
    }
  }

  async closeAll(): Promise<void> {
    const clients = [...this.cache.values()];
    this.cache.clear();
    await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  }
}
