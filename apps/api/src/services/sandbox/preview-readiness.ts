// The preview-readiness contract: `sandbox:ready:{projectId}`.
//
// WHY THIS MODULE EXISTS. The key had one reader — `buildNotReadyResponse` in
// sandbox/routes/sandbox.routes.ts, which builds the 503 body the user actually
// sees — and exactly one writer: the retired mobile preview callback. So for
// every WEB preview the key was never written, and the 503 body reported
// `state: "unknown"` with a null reason and a null strategy, forever. The
// reader's own docblock said the payload was "published by ContainerService",
// which never published anything. (known defect #3.)
//
// The fix is not just to add a writer. Two writers open-coding the same JSON
// shape is how the next drift starts, so the key, the payload and the TTL live
// here and every reader and writer goes through this module.

// Structural, not `Pick<Redis, …>`. ioredis overloads `setex`, so the Pick does
// not match a plain object and every test has to cast. Naming the two calls this
// module actually makes keeps it honest about its dependency and testable
// without a Redis type at all.
export interface ReadinessWriter {
  setex(key: string, ttlSeconds: number, value: string): Promise<unknown>;
}
export interface ReadinessDeleter {
  del(key: string): Promise<unknown>;
}

/** Redis key. A cache of the last known state, not a source of truth. */
export const previewReadinessKey = (projectId: string): string => `sandbox:ready:${projectId}`;

export interface PreviewReadinessPayload {
  /**
   * `ready`  — a dev server answered and the preview is live.
   * `failed` — we waited and it never answered; `reason` says how we know.
   * `none`   — nothing has tried yet.
   */
  state: 'ready' | 'failed' | 'none';
  /** Which dev-server strategy is serving, e.g. `npm-dev`, `expo-proxy`. */
  strategyLabel?: string;
  /** Machine-readable cause when `state` is `failed`. */
  reason?: string;
  /** Last few dev-server log lines. The whole point of the failed state: it is
   *  what turns "Preview not ready" into something a user can act on. */
  devLogTail?: string;
  previewPort?: number;
  previewUrl?: string;
  publishedAt: number;
}

/**
 * TTL. Deliberately longer than the preview-target registration: a target that
 * expires 503s `not_registered`, and this payload is what explains WHY — so it
 * has to outlive the thing it explains, or the explanation vanishes exactly
 * when it is needed.
 */
export const PREVIEW_READINESS_TTL_S = 3600;

/** Best-effort: readiness reporting must never fail a boot or a generation. */
export async function publishPreviewReadiness(
  redis: ReadinessWriter,
  projectId: string,
  payload: Omit<PreviewReadinessPayload, 'publishedAt'>,
  ttlS: number = PREVIEW_READINESS_TTL_S,
): Promise<void> {
  try {
    await redis.setex(
      previewReadinessKey(projectId),
      ttlS,
      JSON.stringify({ ...payload, publishedAt: Date.now() } satisfies PreviewReadinessPayload),
    );
  } catch {
    // Swallowed on purpose. A failed status write must not fail the operation
    // whose status it was reporting.
  }
}

/**
 * Clear on stop. Without this a stopped container keeps answering `ready` from
 * a stale key until the TTL runs out, which is worse than `unknown`: it points
 * the user at a preview that is definitely gone.
 */
export async function clearPreviewReadiness(
  redis: ReadinessDeleter,
  projectId: string,
): Promise<void> {
  try {
    await redis.del(previewReadinessKey(projectId));
  } catch {
    // Best-effort, as above.
  }
}
