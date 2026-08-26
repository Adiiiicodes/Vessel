// Generation service DTOs — TypeBox schemas matching Anton's Pydantic models

import { Type, type Static } from '@sinclair/typebox';
// Imported from the module, not the controller barrel, so the DTOs don't drag
// the whole Astra drive layer (session/opencode-client) into their import graph.
import { MAX_PROMPT_CHARS } from '../../controller/safety-gate.js';

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

/**
 * `project_id` must be a UUID, because every column it reaches is `UUID`.
 *
 * WHY THIS IS A SECURITY CONTROL, NOT TIDINESS
 * --------------------------------------------
 * These fields were `Type.String({ minLength: 1 })`, so `project_id: "x"`
 * validated. It then flowed unchecked into
 * `getProjectHistoricalAvgCostCents()` → `WHERE project_id = $1` against a UUID
 * column, and Postgres raised `22P02 invalid_text_representation`. The
 * pre-flight balance check catches *all* errors and deliberately fails OPEN
 * (`allowed: true, estimated_credits: 0`), so the generation ran unbilled; the
 * post-generation deduction then hit the same `22P02` inside its transaction
 * and rolled the debit back, and that failure is only logged. Net effect: a
 * deterministic, repeatable free generation for anyone who sent a non-UUID id.
 *
 * A `pattern` is used rather than `format: 'uuid'` deliberately: it is enforced
 * by ajv unconditionally, with no dependency on `ajv-formats` being registered.
 *
 * NOTE: this closes the malformed-id path only. A *well-formed* UUID belonging
 * to another user is still accepted here — the route does not resolve the
 * project before billing. That ownership gap is reported separately.
 */
const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

export const PROJECT_ID_CONSTRAINT = { pattern: UUID_PATTERN } as const;

export const ProjectIdSchema = Type.String(PROJECT_ID_CONSTRAINT);

/**
 * The same rule as a runtime regex, for path params validated in a handler
 * rather than by a schema. Shares UUID_PATTERN so the two can never drift.
 */
export const UUID_RE = new RegExp(UUID_PATTERN);

export const TechPreferencesSchema = Type.Object({
  backend_language: Type.Optional(
    Type.Union([Type.Literal('python'), Type.Literal('typescript'), Type.Literal('go'), Type.Null()]),
  ),
  backend_framework: Type.Optional(
    Type.Union([
      Type.Literal('fastapi'),
      Type.Literal('express'),
      Type.Literal('django'),
      Type.Literal('nestjs'),
      Type.Literal('gin'),
      Type.Null(),
    ]),
  ),
  frontend_framework: Type.Optional(
    Type.Union([
      Type.Literal('react'),
      Type.Literal('nextjs'),
      Type.Literal('vue'),
      Type.Literal('svelte'),
      Type.Literal('astro'),
      Type.Null(),
    ]),
  ),
  database: Type.Optional(
    Type.Union([
      Type.Literal('postgresql'),
      Type.Literal('mysql'),
      Type.Literal('sqlite'),
      Type.Literal('mongodb'),
      Type.Null(),
    ]),
  ),
  styling: Type.Optional(
    Type.Union([
      Type.Literal('tailwind'),
      Type.Literal('css_modules'),
      Type.Literal('styled_components'),
      Type.Null(),
    ]),
  ),
  deployment_target: Type.Optional(
    Type.Union([
      Type.Literal('docker'),
      Type.Literal('kubernetes'),
      Type.Literal('vercel'),
      Type.Literal('railway'),
      Type.Literal('fly_io'),
      Type.Null(),
    ]),
  ),
});

// ---------------------------------------------------------------------------
// Plan (sync)
// ---------------------------------------------------------------------------

export const PlanBodySchema = Type.Object({
  prompt: Type.String({ minLength: 10, maxLength: MAX_PROMPT_CHARS }),
  tech_preferences: Type.Optional(Type.Union([TechPreferencesSchema, Type.Null()])),
  stream: Type.Optional(Type.Literal(false)),
});

export type PlanBody = Static<typeof PlanBodySchema>;

// ---------------------------------------------------------------------------
// Stream (SSE)
// ---------------------------------------------------------------------------

export const StreamBodySchema = Type.Object({
  prompt: Type.String({ minLength: 10, maxLength: MAX_PROMPT_CHARS }),
  tech_preferences: Type.Optional(Type.Union([TechPreferencesSchema, Type.Null()])),
  project_id: Type.Optional(Type.Union([ProjectIdSchema, Type.Null()])),
  /**
   * Optional Figma frame URL (figma.com/design|file|proto|board/<key>?node-id=<id>).
   * When present, the frame is ingested and staged into the container as
   * /app/.figma/figma-context.json before the pipeline runs. Absent → the
   * generation is byte-for-byte unchanged.
   */
  figma_url: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  /**
   * Ids returned by POST /generate/attachments. When present, the referenced
   * images are staged into the container as /app/.attachments/<id>.<ext>
   * before the pipeline runs (mirrors the figma_url staging above). A
   * foreign/unknown id 4xxs the request. Absent → zero behavior change.
   */
  attachment_ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /**
   * Explicit build target from the composer's website/mobile selector. When
   * present it STRICTLY selects the engine and BYPASSES IC intent
   * classification:
   *   'web'    → Anton  (website / web app)
   *   'mobile' → Dax    (mobile app)
   *   'both'   → BOTH engines in ONE run (web + mobile app as siblings:
   *              /app/website + /app/mobile-app). The project's platform stays
   *              per-engine — 'both' is an ENGINE SET, not an AstraPlatform.
   * Absent/null → fall back to IC classification (unchanged behavior).
   */
  target: Type.Optional(
    Type.Union([
      Type.Literal('web'),
      Type.Literal('mobile'),
      Type.Literal('both'),
      Type.Null(),
    ]),
  ),
  /**
   * Motion level, derived by the composer from the chosen build type. When
   * present it selects the scaffold template staged into the container AND the
   * motion prompt directives:
   *   'standard' → the plain web/web-db template (unchanged behavior)
   *   'animated' → the `web-experience` template + the motion component rules
   *   '3d'       → the same, plus the one-3D-hero rules
   * Absent/null → 'standard' (byte-identical to today's generation).
   *
   * The composer sends 'animated' for every website now — motion is the
   * baseline there, not an opt-in — and '3d' only for the "3D" build type.
   * 'standard' still arrives from mobile/Figma runs and from API clients.
   */
  style: Type.Optional(
    Type.Union([
      Type.Literal('standard'),
      Type.Literal('animated'),
      Type.Literal('3d'),
      Type.Null(),
    ]),
  ),
  /**
   * "3D" build type sub-option: build interactive WebGL scenes the visitor can
   * spin and explore. Meaningful only alongside `style: '3d'`; ignored
   * otherwise. Absent ⇒ true, which is the default a bare 3D run gets.
   */
  interactive_3d: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  /**
   * The user EXPLICITLY asked for an AI-generated scroll film (the "3D" build
   * type's own switch).
   *
   * This is a SPEND authorisation, not a hint. A film costs real money per run
   * (a fal video job) and is therefore NEVER inferred from the brief alone —
   * see `scrollVideoEligible`. The other two ways to authorise one are words in
   * the brief itself (`briefRequestsVideo`) and an affirmative answer to a
   * clarifying question; all three are explicit acts by the user.
   * Absent/false ⇒ no film, and no fal call.
   */
  scroll_film: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  /**
   * Composer "Admin panel" toggle. When true the generated app is built to be
   * EDITABLE by the hosted admin panel:
   *   - the `web-crud-db` scaffold is forced (the panel needs a real DB), and
   *   - the build prompt gains a section demanding every user-facing string be
   *     externalized into `content/site.json` (the manifest IS the panel's
   *     editing surface — see the template's AGENTS.md contract).
   * Gated server-side: the `adminScaffold.enabled` kill switch (off ⇒ 400
   * ADMIN_PANEL_DISABLED) and the caller's `has_admin_panel` plan feature
   * (missing ⇒ 403 PLAN_FEATURE_REQUIRED, the same shape the admin routes use).
   * Absent/false ⇒ the generation is byte-for-byte unchanged.
   */
  admin_panel: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
});

export type StreamBody = Static<typeof StreamBodySchema>;

// ---------------------------------------------------------------------------
// Attachments (image uploads for the generation pipeline)
// ---------------------------------------------------------------------------

export const AttachmentSchema = Type.Object({
  id: Type.String(),
  url: Type.String(),
  content_type: Type.String(),
  bytes: Type.Integer(),
});

export const AttachmentsUploadResponseSchema = Type.Object({
  attachments: Type.Array(AttachmentSchema),
});

export type AttachmentsUploadResponse = Static<typeof AttachmentsUploadResponseSchema>;

// ---------------------------------------------------------------------------
// Resume (SSE — resume a HITL-paused pipeline)
// ---------------------------------------------------------------------------

export const ResumeBodySchema = Type.Object({
  project_id: Type.String({
    ...PROJECT_ID_CONSTRAINT,
    description: 'Project ID of the paused pipeline to resume',
  }),
});

export type ResumeBody = Static<typeof ResumeBodySchema>;

// ---------------------------------------------------------------------------
// Refine
// ---------------------------------------------------------------------------

export const RefineBodySchema = Type.Object({
  project_id: ProjectIdSchema,
  feedback: Type.String({ minLength: 1 }),
  // Required by the Anton (web) engine; DAX (mobile) self-hydrates from its
  // own caches, so mobile callers may omit both.
  blueprint: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  previous_results: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

export type RefineBody = Static<typeof RefineBodySchema>;

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

export const AgentErrorSchema = Type.Object({
  agent_name: Type.String(),
  error_type: Type.String(),
  message: Type.String(),
  recoverable: Type.Boolean(),
});

// Summary added by core-services to /refine responses (and as an SSE event on
// /plan/stream + /plan/resume). Either a short LLM-written text or a structured
// error object the frontend can branch on.
const SummarySuccessSchema = Type.Object({ text: Type.String() });
const SummaryErrorObjectSchema = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    status: Type.Integer(),
  }),
});
export const SummarySchema = Type.Union([SummarySuccessSchema, SummaryErrorObjectSchema]);

export const ProjectResponseSchema = Type.Object({
  project_id: Type.String(),
  status: Type.Union([
    Type.Literal('success'),
    Type.Literal('partial_failure'),
    Type.Literal('failure'),
  ]),
  plan: Type.Optional(Type.Record(Type.String(), Type.Any())),
  db_schema: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Any()), Type.Null()])),
  uiux_design: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Any()), Type.Null()])),
  backend: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Any()), Type.Null()])),
  frontend: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Any()), Type.Null()])),
  seo_copy: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Any()), Type.Null()])),
  tests: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Any()), Type.Null()])),
  deployment: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Any()), Type.Null()])),
  total_tokens_used: Type.Number(),
  total_cost_estimate_usd: Type.Number(),
  duration_seconds: Type.Number(),
  errors: Type.Optional(Type.Union([Type.Array(AgentErrorSchema), Type.Null()])),
  /** Short LLM-generated summary of the result. Added by core-services on /refine. */
  summary: Type.Optional(SummarySchema),
  /** DAX refinement metadata (bucket, files_changed, commit_sha, iteration, …). */
  refinement: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

export type ProjectResponse = Static<typeof ProjectResponseSchema>;

/**
 * Returns true when the request body is a refinement (follow-up prompt on an
 * existing project) rather than an initial generation. Used to select the
 * correct commit message field and for any other first-gen vs. refinement logic.
 *
 * Criteria:
 *  - RefineBody: always a refinement (has `feedback`, uses `/generate/refine` endpoint)
 *  - PlanBody / StreamBody with an existing `project_id`: continuation of an existing project
 *  - PlanBody / StreamBody without a `project_id`: first generation
 */
export function isRefinementBody(
  body: PlanBody | StreamBody | RefineBody | ResumeBody,
): boolean {
  // Explicit refinement endpoint
  if ('feedback' in body) return true;
  // Plan/stream/resume with an existing project_id is a continuation
  if ('project_id' in body && typeof body.project_id === 'string' && body.project_id.length > 0) {
    return true;
  }
  return false;
}

/**
 * Formats a user prompt into a commit-message-friendly shape:
 *   subject = first line, truncated to 72 chars with an ellipsis if needed
 *   body    = the full prompt text (when it differs from the subject)
 *
 * Empty input falls back to a generic message so we never push an empty commit.
 */
export function formatCommitMessage(promptText: string): string {
  const trimmed = promptText.trim();
  if (!trimmed) return 'update: generated by microdolphin';

  const firstLine = (trimmed.split('\n')[0] ?? '').trim();
  const subject =
    firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine || trimmed.slice(0, 69);
  if (trimmed === subject) return subject;
  return `${subject}\n\n${trimmed}`;
}

/**
 * Extracts the user-facing text from any generation body type and
 * formats it via formatCommitMessage so multi-paragraph prompts produce
 * a readable git history.
 */
export function getCommitMessage(body: PlanBody | StreamBody | RefineBody | ResumeBody): string {
  if ('feedback' in body) return formatCommitMessage(body.feedback);
  if ('prompt' in body) return formatCommitMessage(body.prompt);
  return 'update: generated by microdolphin';
}
