// The orchestrator's input and output, as named types.
//
// Both were inline object literals in the middle of `pipeline.service.ts` — 169
// lines of request shape and 55 of result shape wrapped around a 1,900-line
// method, which is why nothing could state what a generation run TAKES or what
// it PRODUCES without quoting the whole function. The comments are the originals
// and carry the incidents that put each field there; only the indentation moved.

import type { AstraPlatform } from '../controller/index.js';
import type { AttachmentRecord } from '../generation/attachment.repository.js';
import type { AnalysisResult } from '../ingestion/types.js';
import type { QuestionEmitter } from '../generation/questions/pre-build-gate.js';
import type { DataIntentMode } from '../generation/questions/data-intent.js';
import type { ConfirmedSpec } from '../generation/types/partial-gen.types.js';
import type { AstraEngineRun, Lane, MotionLevel } from '../sandbox/pipeline.service.js';

/** Everything one generation run is asked to do. */
export interface WarmRunSpec {
  projectId: string;
  userId: string;
  generationId: string;
  /**
   * Explicit platform target (composer website/mobile selector). Optional:
   * when omitted, falls back to the project's persisted Astra platform
   * (`projects.platform`, set by a prior run's `onSessionId` callback), else
   * defaults to 'web'. A project targets ONE platform per engine (D3) — this
   * replaced the old IC-classify routing (`staticEnginesReason?` / `classify?`)
   * entirely; the only multi-engine input left is the EXPLICIT `engines` below,
   * which the composer's "Web + mobile app" build type sets. The safety BLOCK
   * gate now runs PRE-CLAIM in the route (Controller's `evaluatePromptSafety`),
   * before this method is ever invoked, so there is no in-pipeline block
   * path anymore.
   */
  platform?: AstraPlatform;
  /**
   * EXPLICIT ENGINE SET — the one-shot `target: 'both'` path. `AstraPlatform` is
   * 'web' | 'mobile' and a project's PLATFORM stays per-engine, so "both" cannot
   * be expressed as a platform; it travels here instead. When present it wins
   * over `platform` for engine selection (the platform each engine runs under is
   * still derived per-engine below: dax ⇒ mobile, anton ⇒ web).
   * Absent ⇒ engines are derived from `platform` exactly as before.
   */
  engines?: Lane[];
  /**
   * Composer "Admin panel" toggle. Forces the `web-crud-db` scaffold (the hosted
   * panel needs a real database) regardless of what promptNeedsDatabase inferred,
   * and appends the content-manifest section to the build prompt so every
   * user-facing string lands in `content/site.json` — the panel's editing
   * surface. Authorization (kill switch + plan feature) is enforced in the
   * ROUTE, before this is ever set. Absent/false ⇒ unchanged generation.
   */
  adminPanel?: boolean;
  /**
   * What the user answered when asked what should happen to form submissions
   * (questions/data-intent.ts). This is the ONLY signal that catches a data
   * surface which came from the DOMAIN rather than the prompt — a clinic site
   * gets a booking form whether or not the word "database" was ever typed, and
   * `promptNeedsDatabase` is a keyword match on the prompt, so it never could.
   *
   * 'database'/'database_admin' force a real database scaffold; 'ui_only' is
   * an explicit decision that submissions are not stored, which the build
   * prompt then states outright so the model does not fake a backend to look
   * finished. Absent ⇒ unchanged inference.
   */
  dataIntent?: DataIntentMode;
  /**
   * The expanded brief (questions/brief-expander.ts), when the request was
   * thin enough to warrant one. Written to `.vessel/brief.md` in the workspace
   * so it survives into the project volume and every later refinement can read
   * what this product IS without re-deriving it from the code. Absent ⇒ nothing
   * written.
   */
  expandedBrief?: string;
  /**
   * Motion level from the composer's standard/animated/3D selector. WEB-ONLY —
   * forced back to 'standard' for a mobile platform. 'animated'/'3d' stage the
   * `web-experience` template (which takes precedence over the DB template: a
   * motion site is a landing/marketing site) and inject the motion directives.
   * Absent ⇒ 'standard' ⇒ zero behavior change.
   */
  motionLevel?: MotionLevel;
  /**
   * "3D" build type sub-options, sent as a pair by the route when (and only
   * when) `motionLevel` is '3d'.
   *
   * `interactive3d` absent ⇒ true (a bare 3D run builds scenes).
   * `scrollFilmRequested` absent ⇒ false — a film is a spend, so it is opted
   * into, never defaulted into. See `userRequestedFilm`.
   */
  interactive3d?: boolean;
  scrollFilmRequested?: boolean;
  prompt: string;
  /**
   * The operator's own email, used as `ADMIN_EMAIL` for any sign-in the
   * generated app ships (app-credentials.ts).
   *
   * Optional: absent falls back to a neutral `admin@yourapp.local`, never to
   * the auth skill's `owner@example.com` example — which is the literal
   * address users have been finding baked into their generated apps.
   */
  userEmail?: string | undefined;
  llmEnv: Record<string, string>;
  /** Figma frame attachment (optional — absent → zero behavior change). */
  figmaFileKey?: string | undefined;
  figmaNodeId?: string | undefined;
  /**
   * Resolved image attachments (optional — absent → zero behavior change).
   * Staged into the container at /app/.attachments/<id>.<ext> and their
   * in-container paths passed to the Anton engine dispatch. Web-only for
   * now (Dax's internal endpoint takes no image fields) — see
   * roadmap/phase6.md "refine support deferred (main generation only)".
   */
  attachments?: AttachmentRecord[];
  /**
   * The SAME emitter the route already builds for `runPreBuildQuestionGate`
   * (live SSE write + durable persist). Threaded so the media pipeline can ASK
   * the user which photo should drive the scroll-video hero. The pipeline
   * already owns `this.redis`, so only the emitter needs to travel.
   *
   * ABSENT ⇒ the feature degrades to auto-picking the top-relevance candidate;
   * it never crashes and never blocks. Routes that start a PARTIAL/extend
   * generation deliberately do not pass one — media is greenfield-only.
   */
  questionEmitter?: QuestionEmitter | undefined;
  /**
   * Fired ONCE, from the background media job, the moment a fal clip has
   * actually been produced (and only then — never on the not-wanted, no-source,
   * cancelled or fal-failed paths). The ROUTE owns what this means in money:
   * this service deliberately knows nothing about credits.
   *
   * ABSENT ⇒ the clip is produced and logged as UNMETERED, exactly as it was
   * before this hook existed. Must not throw and must not block: it is called
   * synchronously from a fire-and-forget job (see meterScrollVideoClip).
   */
  onMediaClipGenerated?: (() => void) | undefined;
  onChunk?: (engine: Lane, text: string) => void;
  /**
   * Per-engine STRUCTURED SSE relay — the route forwards these (real Anton/Dax
   * event names + payloads) to the browser so the live agent feed populates.
   */
  onEvent?: (engine: Lane, eventName: string, data: string) => void;
  /** Called once the engines are resolved (lets the route emit routing/project SSE). */
  onEnginesResolved?: (engines: Lane[], reason: string) => void;
  /** Abort → force-kill the in-flight engine exec(s) (inline cancel path). */
  abortSignal?: AbortSignal | undefined;
  /**
   * Partial App Generation mode (B-M1-25). When set: clone the source repo into
   * /app (extend target), run a SINGLE Anton engine in extend mode (web FE+BE is
   * one engine — NOT dual; no IC routing, the gap scope fixes the engine) at the
   * single-engine /app layout, and pass existing_code_context (built from the
   * analysis + frozen spec) + partial_scope + module_spec to the engine. Absent
   * ⇒ ordinary greenfield generation, unchanged.
   */
  partial?:
    | {
        analysis: AnalysisResult;
        confirmedSpec: ConfirmedSpec;
        repoFullName: string;
        branch: string;
        isPublic?: boolean;
        getInstallationToken?: (userId: string) => Promise<string>;
        /**
         * Conversion mode: sample the cloned repo's design/purpose-signal files
         * (threaded to prepareForGeneration). Absent/false ⇒ no sampling.
         */
        sampleDesign?: boolean;
      }
    | undefined;
  /**
   * Explicit companion-backend override. Undefined ⇒ derived: a data-driven
   * greenfield MOBILE app gets a Fastify+Drizzle+Neon backend in <appDir>/server,
   * and a PARTIAL run gets one when the gap scope is the backend itself (D1 —
   * see partialNeedsCompanionBackend). The convert flow passes `false`: a web→app conversion
   * builds an ON-DEVICE app (its prompt seeds local sample data and explicitly
   * says "no backend in this build"), so the always-present "persist it
   * on-device"/"sign in" phrasing must NOT trip promptNeedsDatabase into staging
   * a companion backend the converted app would never call.
   */
  mobileBackend?: boolean | undefined;
  /**
   * CONVERT mode (FIX-H2): the source app's own data files, staged read-only
   * into `/app/.source/<path>` before the agent runs so it can transform real
   * rows verbatim rather than re-imagining their bodies. A conversion is a
   * GREENFIELD run — there is no clone at generate time — so these travel on
   * the persisted ConversionSpec from analyze. Absent/empty ⇒ no staging.
   */
  conversionSourceFiles?: Array<{ path: string; content: string }> | undefined;
}

/** Everything one generation run reports back. */
export interface WarmRunResult {
  ok: boolean;
  /** true ⇢ IC BLOCKed the prompt; nothing ran. `engines` is empty. */
  blocked: boolean;
  blockReason: string | null;
  engines: Lane[];
  containerId: string | null;
  previewPort: number;
  previewUrl: string | null;
  /**
   * Second preview URL of a DUAL web+mobile project — the `mobile-<projectId>`
   * host serving the Expo web build from /app/mobile-app. null for every
   * single-engine project, and for a dual project whose mobile lane didn't come
   * up. Purely additive: callers that only read `previewUrl` keep working.
   */
  mobilePreviewUrl: string | null;
  zipKey: string | null;
  perEngine: AstraEngineRun[];
  /** true if the client disconnected and an engine was force-killed. */
  cancelled: boolean;
  /**
   * true if ANY engine's HTTP drive was killed by the INTERNAL total-duration
   * timeout (engine-http.client's timeoutCtl) rather than the client — a
   * wedged engine, not a user cancel. NOT billed; the route maps this to
   * termination reason 'timed_out' (status 'failed', same as failed_pipeline).
   */
  timedOut: boolean;
  /**
   * Sign-in credentials this run provisioned into the app's `.env.local`, for
   * the post-generation chat message that tells the user what they are.
   *
   * Null when the run has no web half or the env write failed. The
   * SESSION_SECRET is deliberately not carried: it signs the cookie, the user
   * never types it, and widening where it travels only adds places it can be
   * logged.
   */
  appCredentials: { email: string; password: string } | null;
  /**
   * DELIVERY GROUNDING (night3/admin-db-precedence, 2026-08-05) — facts the
   * post-generation summary message is gated on, so it can never claim more
   * than the run actually delivered. Both null when the underlying check never
   * ran (cancelled/timed-out run, mobile-only run for the gate, no web lane for
   * the DB check) — the route only consults these when `warmTerminationReason
   * === 'completed'`, so a null here is never mistaken for a negative finding.
   */
  adminDbProvisioned: boolean | null;
  /**
   * `clean_build_gate`'s own verdict for this run — false when the gate ran out
   * its repair budget without reaching a clean build (`clean_build_gate_unresolved`),
   * true when it reported clean, null when the gate is disabled or never ran
   * (mobile-only run, engine exited non-zero before the gate block, or the
   * gate threw and was swallowed). `warmTerminationReason` is derived from
   * engine exit codes alone and does NOT already carry this — a run can exit
   * 0 and still never have gotten a clean, verified build.
   */
  cleanBuildVerified: boolean | null;
}
