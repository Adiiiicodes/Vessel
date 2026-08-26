// fal.ai image→video client (scroll-video hero) + the GENERIC fal queue runner
// every other fal client in this folder is built on (see image-gen.client.ts).
//
// HOST-SIDE ONLY: the generation sandbox has zero network egress, so the video
// is produced HERE (core-services, unrestricted egress), decoded into local
// WebP frames, and staged into the generated site as plain files. Nothing in
// this module is ever reachable from inside a container.
//
// Contract mirrors images/unsplash.client.ts — TIMEOUT-BOUNDED and
// DEGRADED-SAFE: every failure mode (missing key, HTTP error, queue failure,
// timeout, abort, unparseable body, missing output URL) resolves to `null`.
// It NEVER throws — not even for a malformed argument from a non-TypeScript
// caller — so a slow or down fal.ai degrades to a build without the
// scroll-video hero instead of failing or stalling the generation.
//
// The status poll tolerates up to MAX_CONSECUTIVE_POLL_FAILURES transient
// failures (see below): a blip on the status endpoint is not the job failing,
// and the clip is already paid for by the time polling starts.
//
// fal's queue API is a three-step protocol:
//   1. POST https://queue.fal.run/{model}     → { request_id, status_url, response_url }
//   2. GET  status_url  (repeat)              → { status: IN_QUEUE | IN_PROGRESS | COMPLETED }
//   3. GET  response_url once COMPLETED       → the model's own result payload
// Auth on every call is `Authorization: Key <FAL_API_KEY>` (not Bearer).

// FAL_BASE_URL is a deliberate process-env escape hatch (mirroring
// OPENROUTER_BASE_URL and FFPROBE_PATH): it lets offline E2E runs point the
// whole queue protocol at a local mock server without a schema change. Unset
// (production) it is the real fal queue host.
const FAL_QUEUE_BASE = (process.env['FAL_BASE_URL'] ?? '').trim().replace(/\/+$/, '') || 'https://queue.fal.run';

/** Terminal success state in fal's queue state machine. */
const STATUS_COMPLETED = 'COMPLETED';
/** Non-terminal states — anything else (FAILED, ERROR, …) aborts the poll. */
const STATUS_IN_FLIGHT = new Set(['IN_QUEUE', 'IN_PROGRESS']);

/**
 * Consecutive failed status polls TOLERATED; the next one after this abandons
 * the run (3 tolerated ⇒ the 4th aborts).
 *
 * A status poll failing is NOT the same as the job failing: a 502 from fal's
 * edge, a dropped socket, or one unparseable body would otherwise throw away a
 * clip that is already generating and ALREADY PAID FOR. The counter resets on
 * any successful poll, so this tolerates blips without tolerating an outage —
 * and it can never extend the run, because the overall deadline still bounds
 * the loop (an exhausted budget makes falFetch return null immediately, which
 * counts as a miss and exits on the next loop check).
 *
 * An explicit terminal status FROM fal (FAILED/ERROR/…) still aborts at once:
 * that is an answer, not a blip.
 */
const MAX_CONSECUTIVE_POLL_FAILURES = 3;

/**
 * Floor for the inter-poll sleep. `Math.min(pollIntervalMs, remaining)` alone
 * can compute a near-zero delay as the budget runs down (or from a misconfigured
 * interval), turning the poll loop into a hot spin that hammers fal's status
 * endpoint hundreds of times a second and invites rate-limiting.
 */
const MIN_POLL_SLEEP_MS = 250;

/**
 * Minimal structured-logger shape satisfied by both a pino `logger` and a
 * request-scoped `fastify.log`. Kept local (not imported) so this module never
 * pulls in the env-validated app config and stays unit-testable without a full
 * environment — same rationale as images/unsplash.client.ts's ImageLogger.
 * `debug` is optional (a minimal test double satisfying info/warn still
 * type-checks) and is used only to dump an unrecognised result shape.
 */
export interface MediaLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  debug?(obj: Record<string, unknown>, msg: string): void;
}

/** What to animate, and for how long. */
/**
 * Clip lengths the kling-class image-to-video endpoints actually accept.
 *
 * `duration` is an ENUM on fal, not a number: the v2.5-turbo/pro schema allows
 * `5` and `10` and nothing else. Sending anything else is rejected, and the
 * rejection is invisible from the outside — the poster is already staged, so the
 * page renders a background image that never scrubs.
 *
 * That is exactly what shipped: `SCROLL_VIDEO_DURATION_SECONDS` was raised to 8
 * on 2026-08-14 to give the camera journey more room, and every clip since was
 * refused. Five test runs were spent looking for the cause in the component, the
 * prompt and the host binaries.
 */
export const FAL_CLIP_DURATIONS: readonly number[] = Object.freeze([5, 10]);

/**
 * Coerce a configured clip length to the nearest value fal will accept.
 *
 * SNAPS rather than validating-and-failing on purpose: the length is a tuning
 * knob, and an operator who sets 8 wants "a longer clip", not "no clip". Ties go
 * UP — a slightly longer film is the better failure for a knob whose whole
 * purpose is giving the camera room to travel.
 */
export function snapClipDuration(seconds: number): number {
  const allowed = FAL_CLIP_DURATIONS;
  const fallback = allowed[0] ?? 5;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return fallback;

  let best = fallback;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const candidate of allowed) {
    const gap = Math.abs(candidate - seconds);
    // `<=` gives ties to the LATER (longer) entry, since `allowed` is ascending.
    if (gap <= bestGap) {
      bestGap = gap;
      best = candidate;
    }
  }
  return best;
}

export interface GenerateVideoInput {
  /** Publicly reachable still image the model animates (e.g. an Unsplash URL). */
  imageUrl: string;
  /** Single-shot camera/subject motion description (see camera-moves.ts). */
  motionPrompt: string;
  /** Requested clip length in seconds. */
  durationSeconds: number;
}

/**
 * Everything `runFalQueueJob` needs — i.e. everything the QUEUE PROTOCOL needs,
 * with nothing model-specific in it.
 *
 * Deliberately the base of both fal client configs in this folder: the retry
 * tolerance, the poll floor and the single overall deadline are properties of
 * the protocol, not of video, so a second client (image-gen.client.ts) inherits
 * them rather than re-deriving them and drifting.
 */
export interface FalQueueConfig {
  /** FAL_API_KEY. Empty ⇒ feature disabled ⇒ returns null with no HTTP call. */
  apiKey: string;
  /** Model slug, e.g. 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video'. */
  model: string;
  /** Overall budget for submit + poll + fetch-result, in ms. */
  timeoutMs: number;
  /** Delay between status polls, in ms. */
  pollIntervalMs: number;
  log?: MediaLogger | undefined;
}

export interface FalVideoConfig extends FalQueueConfig {
  /**
   * Requested output resolution, e.g. '1080p'. Sent verbatim as `resolution`
   * when set; omitted entirely when empty so a model without the field is
   * unaffected. This is the only lever that raises delivered quality — the
   * frame extractor never upscales past what the model returns.
   */
  resolution?: string | undefined;
}

export interface FalVideoResult {
  /** Remote URL of the produced clip — download it host-side, never ship it. */
  videoUrl: string;
}

// ── Raw fal.ai response subsets (only the fields we read) ────────────────────
interface FalSubmitResponse {
  request_id?: string;
  status_url?: string;
  response_url?: string;
}
interface FalStatusResponse {
  status?: string;
  response_url?: string;
}
/**
 * Result payload shapes seen across image-to-video models. There is no shared
 * fal schema: kling returns `{ video: { url } }`, some wrappers return a flat
 * `video_url`, and a few nest under `output`. All three are probed.
 */
interface FalResultResponse {
  video?: { url?: string };
  video_url?: string;
  output?: { video?: { url?: string } };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Trim anything, tolerating a non-string (never throws). */
function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * How long to wait before the next status poll.
 *
 * NaN-hardened on purpose: a NaN `pollIntervalMs` (a set-but-empty env var used
 * to reach config as NaN) makes `Math.min(NaN, remaining)` NaN, `Math.max(250,
 * NaN)` NaN, and `setTimeout(NaN)` fire on the next tick — a ~1000/s hammer on
 * fal's status endpoint for the whole budget. Fall back to the floor instead.
 */
function pollSleepMs(pollIntervalMs: number, remaining: number): number {
  const interval =
    typeof pollIntervalMs === 'number' && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
      ? pollIntervalMs
      : MIN_POLL_SLEEP_MS;
  return Math.max(MIN_POLL_SLEEP_MS, Math.min(interval, remaining));
}

/**
 * Pull the output video URL out of a fal result payload, tolerating the three
 * known shapes. Returns null when none matches — callers should log the raw
 * shape so a new model's schema is one grep away.
 */
export function extractVideoUrl(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const r = body as FalResultResponse;
  const candidates = [r.video?.url, r.video_url, r.output?.video?.url];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  return null;
}

/**
 * One authenticated fal.ai request bounded by the REMAINING overall budget
 * (AbortController per request, like unsplash.client.ts). Returns null on an
 * exhausted budget, a non-2xx, a network error/abort, or an unparseable body.
 */
async function falFetch<T>(
  url: string,
  init: { method: 'GET' | 'POST'; body?: string },
  cfg: FalQueueConfig,
  deadline: number,
  caller: string,
): Promise<T | null> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    cfg.log?.warn({ provider: 'fal', caller }, 'fal_budget_exhausted');
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining);
  try {
    const response = await fetch(url, {
      method: init.method,
      headers: {
        Authorization: `Key ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: controller.signal,
    });
    if (!response.ok) {
      cfg.log?.warn({ provider: 'fal', caller, status: response.status }, 'fal_request_non_ok');
      return null;
    }
    return (await response.json()) as T;
  } catch (err) {
    // AbortError (budget elapsed) and any network/parse failure both degrade.
    cfg.log?.warn({ provider: 'fal', caller, err: (err as Error).message }, 'fal_request_failed');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What one completed queue job hands back to a model-specific client. */
export interface FalQueueJobResult {
  /** The model's OWN result payload — shape-tolerant extraction is the caller's. */
  result: unknown;
  /** Wall time from submit to result, in ms (for the caller's success log). */
  latencyMs: number;
  /** The trimmed model slug actually submitted, for logging. */
  model: string;
}

/**
 * Run ONE fal queue job end to end: submit → poll → fetch result.
 *
 * This is the whole protocol and NOTHING else — the request body and the result
 * shape are the caller's business. It exists so every fal client in this folder
 * shares one implementation of the three behaviours that are expensive to get
 * subtly different: the single overall deadline, the MAX_CONSECUTIVE_POLL_FAILURES
 * blip tolerance (a poll failing is not the job failing, and the job is already
 * paid for), and the MIN_POLL_SLEEP_MS floor that stops a NaN interval hammering
 * fal's status endpoint.
 *
 * Returns null on ANY failure — missing key/model, HTTP error, a queue state
 * other than IN_QUEUE/IN_PROGRESS/COMPLETED, or the overall timeout elapsing.
 * NEVER throws, not even for a malformed argument from a non-TypeScript caller.
 */
export async function runFalQueueJob(
  body: Record<string, unknown>,
  cfg: FalQueueConfig,
): Promise<FalQueueJobResult | null> {
  if (typeof cfg !== 'object' || cfg === null) return null;
  const model = trimmedString(cfg.model);
  if (trimmedString(cfg.apiKey).length === 0 || model.length === 0) return null;

  // The one statement in this function that can throw (a circular structure, a
  // throwing toJSON). Serialising BEFORE the deadline is started keeps the
  // never-throws contract without costing budget.
  let payload: string;
  try {
    payload = JSON.stringify(body ?? {});
  } catch (err) {
    cfg.log?.warn(
      { provider: 'fal', model, err: (err as Error).message },
      'fal_submit_body_unserializable',
    );
    return null;
  }

  const startedAt = Date.now();
  const deadline = startedAt + cfg.timeoutMs;

  // 1 ── submit
  const submitUrl = `${FAL_QUEUE_BASE}/${model.replace(/^\/+/, '')}`;
  const submitted = await falFetch<FalSubmitResponse>(
    submitUrl,
    { method: 'POST', body: payload },
    cfg,
    deadline,
    'fal_submit',
  );
  if (!submitted) return null;

  const statusUrl = typeof submitted.status_url === 'string' ? submitted.status_url : '';
  let responseUrl = typeof submitted.response_url === 'string' ? submitted.response_url : '';
  if (statusUrl.length === 0) {
    cfg.log?.warn(
      { provider: 'fal', model, request_id: submitted.request_id ?? null },
      'fal_submit_missing_status_url',
    );
    return null;
  }

  // 2 ── poll until COMPLETED, a terminal error, too many consecutive transient
  //       poll failures, or the overall budget elapses
  let completed = false;
  let consecutiveFailures = 0;
  while (Date.now() < deadline) {
    const status = await falFetch<FalStatusResponse>(
      statusUrl,
      { method: 'GET' },
      cfg,
      deadline,
      'fal_status',
    );

    if (!status) {
      // TRANSIENT: the poll failed, not the job. Abandoning here would discard a
      // clip fal is already rendering (and billing) over one bad response.
      consecutiveFailures += 1;
      if (consecutiveFailures > MAX_CONSECUTIVE_POLL_FAILURES) {
        cfg.log?.warn(
          { provider: 'fal', model, failures: consecutiveFailures },
          'fal_status_poll_failed_repeatedly',
        );
        return null;
      }
      const remainingAfterMiss = deadline - Date.now();
      if (remainingAfterMiss <= 0) break;
      await sleep(pollSleepMs(cfg.pollIntervalMs, remainingAfterMiss));
      continue;
    }
    // A good poll clears the blip counter: the tolerance is for CONSECUTIVE
    // failures, so a flaky endpoint can never accumulate its way to an abort.
    consecutiveFailures = 0;

    if (typeof status.response_url === 'string' && status.response_url.length > 0) {
      responseUrl = status.response_url;
    }
    const state = typeof status.status === 'string' ? status.status.toUpperCase() : '';
    if (state === STATUS_COMPLETED) {
      completed = true;
      break;
    }
    if (!STATUS_IN_FLIGHT.has(state)) {
      // TERMINAL: fal answered, and the answer is failure. Never retried.
      cfg.log?.warn({ provider: 'fal', model, status: state }, 'fal_status_unexpected');
      return null;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(pollSleepMs(cfg.pollIntervalMs, remaining));
  }
  if (!completed) {
    cfg.log?.warn(
      { provider: 'fal', model, timeout_ms: cfg.timeoutMs },
      'fal_generate_timeout',
    );
    return null;
  }
  if (responseUrl.length === 0) {
    cfg.log?.warn({ provider: 'fal', model }, 'fal_missing_response_url');
    return null;
  }

  // 3 ── fetch the result payload
  const result = await falFetch<unknown>(
    responseUrl,
    { method: 'GET' },
    cfg,
    deadline,
    'fal_result',
  );
  if (result === null) return null;

  return { result, latencyMs: Date.now() - startedAt, model };
}

/**
 * Animate a still image into a short continuous clip via fal.ai's queue API.
 *
 * The request body is built GENERICALLY for image-to-video models
 * (`{ prompt, image_url, duration }`) so swapping FAL_VIDEO_MODEL does not
 * require a code change. Returns null on ANY failure — missing key, HTTP
 * error, a queue state other than IN_QUEUE/IN_PROGRESS/COMPLETED, the overall
 * timeout elapsing, or a result payload with no recognisable video URL.
 * Never throws.
 */
export async function generateVideoFromImage(
  input: GenerateVideoInput,
  cfg: FalVideoConfig,
): Promise<FalVideoResult | null> {
  // Defensive argument handling: the trims used to sit outside any guard, so a
  // malformed/undefined input THREW instead of returning null and broke the
  // never-throws contract for non-TypeScript callers.
  if (typeof cfg !== 'object' || cfg === null) return null;
  if (typeof input !== 'object' || input === null) return null;
  const imageUrl = trimmedString(input.imageUrl);
  const motionPrompt = trimmedString(input.motionPrompt);
  if (imageUrl.length === 0) return null;

  const job = await runFalQueueJob(
    // `resolution` is sent because the displayed film is the product's
    // showpiece: measured, kling-class defaults came back 1280x854, and the
    // extractor never upscales, so the ONLY way to raise delivered quality is
    // to ask the model for it. Models that don't know the field ignore it
    // (fal's schemas are permissive), so this stays swap-safe — the rest of
    // the body is deliberately generic across image-to-video models.
    {
      prompt: motionPrompt,
      image_url: imageUrl,
      duration: snapClipDuration(input.durationSeconds),
      ...(cfg.resolution ? { resolution: cfg.resolution } : {}),
    },
    cfg,
  );
  if (!job) return null;

  const videoUrl = extractVideoUrl(job.result);
  if (videoUrl === null) {
    // A new/changed model schema lands here. Dump the raw shape so the fix is
    // a one-line addition to extractVideoUrl rather than a debugging session.
    cfg.log?.debug?.({ provider: 'fal', model: job.model, raw: job.result }, 'fal_result_shape');
    cfg.log?.warn(
      {
        provider: 'fal',
        model: job.model,
        keys:
          typeof job.result === 'object' && job.result !== null ? Object.keys(job.result) : [],
      },
      'fal_result_no_video_url',
    );
    return null;
  }

  cfg.log?.info(
    {
      provider: 'fal',
      caller: 'scroll_video',
      model: job.model,
      duration_s: input.durationSeconds,
      latency_ms: job.latencyMs,
    },
    'fal_video_generated',
  );
  return { videoUrl };
}
