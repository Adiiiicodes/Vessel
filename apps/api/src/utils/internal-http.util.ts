// Phase B9 — Single source of truth for the internal-call auth layer.
//
// Two modes, driven by `INTERNAL_MTLS_ENABLED`:
//
//   V1 / shared-secret (default):
//     - Outbound: HTTP, X-Internal-Token header per call.
//     - Inbound: validate the shared-secret header with timingSafeEqual.
//
//   V2 / mTLS:
//     - Outbound: HTTPS undici Pool with { ca, cert, key } loaded from disk.
//     - Inbound: trust Envoy's X-Forwarded-Client-Cert (XFCC) header. Envoy
//       terminates mTLS in front of CoreService and stamps the validated
//       client identity onto every request. We verify the header is present
//       and (optionally) extract the Subject for logging.
//
// Both modes route through this helper so callers (the agent client, future
// LLM-gateway client, IC client) don't replicate the toggle logic.

import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { Pool, type Dispatcher } from 'undici';
import type { FastifyRequest } from 'fastify';
import { AppError } from '@vessel/shared';
/**
 * Header carrying the shared internal secret on host->container calls.
 * (Previously exported from the retired engine's type module.)
 */
export const HEADER_INTERNAL_TOKEN = 'x-internal-token';

// Envoy's standard "X-Forwarded-Client-Cert" header — present when Envoy
// has validated the upstream client cert and wants downstream services to
// know who the caller is. Format (comma-separated key=value pairs):
//   By=<server-uri>;Hash=<sha256>;Cert=<url-encoded-pem>;Subject="CN=..."
export const HEADER_XFCC = 'x-forwarded-client-cert';

export interface InternalAuthConfig {
  internalSharedSecret: string;
  internalMtlsEnabled: boolean;
  internalMtlsCaPath: string;
  internalMtlsClientCertPath: string;
  internalMtlsClientKeyPath: string;
}

export interface DispatcherBundle {
  /** Pass to undici.request / undici.fetch as the `dispatcher` option. */
  dispatcher: Dispatcher;
  /** Origin URL — http:// for V1, https:// for mTLS. Callers concat the path. */
  origin: string;
  /** Headers every outbound call should include. Empty in mTLS mode. */
  headers: Record<string, string>;
  /** Caller invokes this when the underlying container is destroyed. */
  close: () => Promise<void>;
}

export interface BuildDispatcherOptions {
  bridgeIp: string;
  port: number;
  config: InternalAuthConfig;
  /** Test seam — bypasses Pool construction. */
  dispatcherOverride?: Dispatcher;
}

/**
 * Build the dispatcher + auth bundle for an outbound internal call. mTLS
 * mode reads cert/key/ca from disk synchronously at construction time
 * (once per pool, not per request) — same lifetime as the Pool itself.
 *
 * Throws `INTERNAL_MTLS_CONFIG` if mTLS is enabled but any file is missing
 * or unreadable. Throws `INTERNAL_AUTH_MISCONFIGURED` if both mTLS is off
 * and the shared secret is empty — silent allow would be a security bug.
 */
export function buildInternalDispatcher(opts: BuildDispatcherOptions): DispatcherBundle {
  const { bridgeIp, port, config, dispatcherOverride } = opts;

  if (config.internalMtlsEnabled) {
    const tls = loadTlsMaterial(config);
    const origin = `https://${bridgeIp}:${port}`;
    if (dispatcherOverride) {
      return {
        dispatcher: dispatcherOverride,
        origin,
        headers: {},
        close: async () => undefined,
      };
    }
    const pool = new Pool(origin, {
      connections: 4,
      pipelining: 1,
      keepAliveTimeout: 60_000,
      connect: { ca: tls.ca, cert: tls.cert, key: tls.key },
    });
    return {
      dispatcher: pool,
      origin,
      headers: {},
      close: () => pool.close(),
    };
  }

  // V1 / shared-secret mode
  if (!config.internalSharedSecret) {
    throw new AppError(
      'INTERNAL_SHARED_SECRET is empty and INTERNAL_MTLS_ENABLED is false — set one or the other before serving traffic',
      { code: 'INTERNAL_AUTH_MISCONFIGURED', statusCode: 500 },
    );
  }
  const origin = `http://${bridgeIp}:${port}`;
  if (dispatcherOverride) {
    return {
      dispatcher: dispatcherOverride,
      origin,
      headers: { [HEADER_INTERNAL_TOKEN]: config.internalSharedSecret },
      close: async () => undefined,
    };
  }
  const pool = new Pool(origin, {
    connections: 4,
    pipelining: 1,
    keepAliveTimeout: 60_000,
  });
  return {
    dispatcher: pool,
    origin,
    headers: { [HEADER_INTERNAL_TOKEN]: config.internalSharedSecret },
    close: () => pool.close(),
  };
}

interface LoadedTls {
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
}

function loadTlsMaterial(config: InternalAuthConfig): LoadedTls {
  try {
    return {
      ca: readFileSync(config.internalMtlsCaPath),
      cert: readFileSync(config.internalMtlsClientCertPath),
      key: readFileSync(config.internalMtlsClientKeyPath),
    };
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new AppError(
      `Failed to load mTLS material: ${cause}. Verify the files exist and are readable: ${[
        config.internalMtlsCaPath,
        config.internalMtlsClientCertPath,
        config.internalMtlsClientKeyPath,
      ].join(', ')}`,
      { code: 'INTERNAL_MTLS_CONFIG', statusCode: 500 },
    );
  }
}

// ── Inbound validation ──────────────────────────────────────────────────────

export type InboundAuthResult =
  | { ok: true; subject?: string | undefined }
  | { ok: false; reason: string };

/**
 * Validate an inbound `/internal/*` request based on the current mode.
 * mTLS mode: trust Envoy's XFCC header (Envoy already verified the cert).
 * Shared-secret mode: timingSafeEqual on X-Internal-Token.
 *
 * Returns `{ ok: true, subject? }` on success; the callback route logs
 * `subject` for audit when it's present. On failure, `reason` is a short
 * code suitable for warn-level logging — never user-facing.
 */
export function validateIncomingInternal(
  request: FastifyRequest,
  config: InternalAuthConfig,
): InboundAuthResult {
  if (config.internalMtlsEnabled) {
    const raw = request.headers[HEADER_XFCC];
    const xfcc = Array.isArray(raw) ? raw[0] : raw;
    if (!xfcc) return { ok: false, reason: 'mtls_xfcc_missing' };
    const subject = parseXfccSubject(xfcc);
    if (!subject) return { ok: false, reason: 'mtls_xfcc_no_subject' };
    return { ok: true, subject };
  }

  if (!config.internalSharedSecret) return { ok: false, reason: 'shared_secret_unconfigured' };

  const raw = request.headers[HEADER_INTERNAL_TOKEN];
  const provided = Array.isArray(raw) ? raw[0] : raw;
  if (!provided) return { ok: false, reason: 'missing_token' };

  const a = Buffer.from(provided);
  const b = Buffer.from(config.internalSharedSecret);
  if (a.length !== b.length) return { ok: false, reason: 'token_length_mismatch' };
  if (!timingSafeEqual(a, b)) return { ok: false, reason: 'token_mismatch' };
  return { ok: true };
}

/**
 * Pull `Subject="..."` out of an XFCC header. Envoy URL-encodes the
 * subject so commas/spaces inside the CN don't break the outer parser.
 * Returns null if the header is malformed or has no Subject.
 */
function parseXfccSubject(xfcc: string): string | null {
  const match = /Subject="([^"]+)"/.exec(xfcc);
  if (!match || !match[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
