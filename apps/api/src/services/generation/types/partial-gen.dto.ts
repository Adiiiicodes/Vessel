// Partial App Generation DTOs — TypeBox schemas for the /generate/partial/* HTTP
// boundary. Request bodies + the value schemas reused in route responses.
//
// The `Static<>` types are kept structurally identical to the internal types in
// partial-gen.types.ts; the compile-time `Expect<Equals<...>>` assertions at the
// bottom fail typecheck if they ever drift (the DONE-WHEN for task B-M1-03).

import { Type, type Static } from '@sinclair/typebox';
import { TechPreferencesSchema } from './generation.dto.js';
import type {
  AnalysisResult,
  Question,
  SpecSummary,
  GapTarget,
  Answer,
  SlotValue,
  UnderstandingOverrides,
  ConfirmedSpec,
  Delivery,
  SessionError,
  PartialGenStatus,
  SessionMode,
} from './partial-gen.types.js';
import type { ConversionSpec } from '../../conversion/index.js';

// ---------------------------------------------------------------------------
// Shared value schemas
// ---------------------------------------------------------------------------

const PartialScopeSchema = Type.Union([
  Type.Literal('web_frontend'),
  Type.Literal('web_backend'),
  Type.Literal('mobile_app'),
  Type.Literal('mobile_backend'),
  Type.Literal('admin_panel'),
  Type.Literal('module'),
]);

const ProjectTypeSchema = Type.Union([
  Type.Literal('frontend'),
  Type.Literal('backend'),
  Type.Literal('fullstack'),
  Type.Literal('monorepo'),
  Type.Literal('mobile'),
  Type.Literal('unknown'),
]);

const WorkspaceKindSchema = Type.Union([
  Type.Literal('frontend'),
  Type.Literal('backend'),
  Type.Literal('mobile'),
  Type.Literal('fullstack'),
  Type.Literal('unknown'),
]);

const SlotAnswerTypeSchema = Type.Union([
  Type.Literal('text'),
  Type.Literal('single_select'),
  Type.Literal('multi_select'),
  Type.Literal('boolean'),
]);

// string | string[] | boolean
const SlotValueSchema = Type.Union([
  Type.String(),
  Type.Array(Type.String()),
  Type.Boolean(),
]);

const SlotOptionSchema = Type.Object({
  value: Type.String(),
  label: Type.String(),
});

// ---------------------------------------------------------------------------
// AnalysisResult (Subsystem A output)
// ---------------------------------------------------------------------------

const StackInfoSchema = Type.Object({
  languages: Type.Array(Type.String()),
  frameworks: Type.Array(Type.String()),
  package_manager: Type.Union([Type.String(), Type.Null()]),
  database: Type.Union([Type.String(), Type.Null()]),
  styling: Type.Union([Type.String(), Type.Null()]),
  deploy_target: Type.Union([Type.String(), Type.Null()]),
  confidence: Type.Number(),
});

const WorkspaceSchema = Type.Object({
  path: Type.String(),
  kind: WorkspaceKindSchema,
  framework: Type.Union([Type.String(), Type.Null()]),
});

const RouteInfoSchema = Type.Object({
  method: Type.String(),
  path: Type.String(),
  handler_ref: Type.Union([Type.String(), Type.Null()]),
});

const ClientCallSchema = Type.Object({
  method: Type.String(),
  path: Type.String(),
  source_ref: Type.Union([Type.String(), Type.Null()]),
});

const DbTableSchema = Type.Object({
  table: Type.String(),
  columns: Type.Array(Type.String()),
});

const AuthInfoSchema = Type.Object({
  scheme: Type.String(),
  ref: Type.Union([Type.String(), Type.Null()]),
});

const PresentInventorySchema = Type.Object({
  routes: Type.Array(RouteInfoSchema),
  client_calls: Type.Array(ClientCallSchema),
  db_schema: Type.Array(DbTableSchema),
  auth: Type.Union([AuthInfoSchema, Type.Null()]),
  modules: Type.Array(Type.String()),
});

const MissingItemSchema = Type.Object({
  kind: PartialScopeSchema,
  summary: Type.String(),
  confidence: Type.Number(),
  rationale: Type.String(),
});

const RuntimeHealthSchema = Type.Object({
  service: Type.String(),
  url: Type.Union([Type.String(), Type.Null()]),
  status: Type.Union([Type.Literal('up'), Type.Literal('down'), Type.Literal('unknown')]),
  http_status: Type.Union([Type.Integer(), Type.Null()]),
});

const RuntimeInfoSchema = Type.Object({
  ran: Type.Boolean(),
  reason: Type.Optional(Type.String()),
  services_started: Type.Array(Type.String()),
  health: Type.Array(RuntimeHealthSchema),
});

export const AnalysisResultSchema = Type.Object({
  stack: StackInfoSchema,
  project_type: ProjectTypeSchema,
  workspaces: Type.Array(WorkspaceSchema),
  present: PresentInventorySchema,
  missing: Type.Array(MissingItemSchema),
  runtime: RuntimeInfoSchema,
});

export type AnalysisResultDto = Static<typeof AnalysisResultSchema>;

// ---------------------------------------------------------------------------
// Dialogue value schemas
// ---------------------------------------------------------------------------

export const QuestionSchema = Type.Object({
  slot_id: Type.String(),
  question: Type.String(),
  why: Type.String(),
  answer_type: SlotAnswerTypeSchema,
  options: Type.Optional(Type.Array(SlotOptionSchema)),
  inferred_default: Type.Union([SlotValueSchema, Type.Null()]),
  required: Type.Boolean(),
  group_id: Type.Union([Type.String(), Type.Null()]),
});

export type QuestionDto = Static<typeof QuestionSchema>;

// The answer value MUST NOT be a plain Type.Union([String, Array, Boolean, Null]):
// ajv (Fastify's default coerceTypes:true) coerces an anyOf to its FIRST branch, so
// a boolean `false` or array `["dashboard"]` answer is rewritten to the string
// "false"/"dashboard" before the handler runs — which then fails the per-slot type
// check in the service (validateAnswers). A multi-type schema validates the shape
// WITHOUT coercion (ajv only coerces a value that matches none of the listed types),
// and Type.Unsafe keeps the Static type exact for the _EqAnswer alignment assertion.
const AnswerValueSchema = Type.Unsafe<SlotValue | null>({
  type: ['string', 'array', 'boolean', 'null'],
});

const AnswerSchema = Type.Object({
  slot_id: Type.String(),
  value: AnswerValueSchema,
  skipped: Type.Boolean(),
});

export const SpecSummarySchema = Type.Object({
  will_build: Type.Array(Type.String()),
  will_modify: Type.Array(Type.String()),
  assumptions: Type.Array(Type.String()),
  estimated_credits: Type.Number(),
});

export type SpecSummaryDto = Static<typeof SpecSummarySchema>;

const GapTargetSchema = Type.Object({
  kind: PartialScopeSchema,
  summary: Type.String(),
  module_spec: Type.Union([Type.String(), Type.Null()]),
});

const UnderstandingOverridesSchema = Type.Object({
  stack: Type.Optional(Type.Partial(StackInfoSchema)),
  project_type: Type.Optional(ProjectTypeSchema),
  corrections: Type.Optional(Type.Record(Type.String(), Type.String())),
});

// ---------------------------------------------------------------------------
// Session / spec / delivery value schemas
// ---------------------------------------------------------------------------

export const PartialGenStatusSchema = Type.Union([
  Type.Literal('created'),
  Type.Literal('analyzing'),
  Type.Literal('analyzed'),
  Type.Literal('understanding_confirmed'),
  Type.Literal('interviewing'),
  Type.Literal('scope_confirmed'),
  Type.Literal('generating'),
  Type.Literal('generated'),
  Type.Literal('delivering'),
  Type.Literal('delivered'),
  Type.Literal('analysis_failed'),
  Type.Literal('generation_failed'),
  Type.Literal('delivery_failed'),
  Type.Literal('cancelled'),
]);

const ConfirmedSpecSchema = Type.Object({
  gap_target: GapTargetSchema,
  partial_scope: PartialScopeSchema,
  resolved_slots: Type.Record(Type.String(), Type.Union([SlotValueSchema, Type.Null()])),
  summary: SpecSummarySchema,
  module_spec: Type.Union([Type.String(), Type.Null()]),
});

const DeliveryModeSchema = Type.Union([
  Type.Literal('pull_request'),
  Type.Literal('branch_only'),
]);

const DeliverySchema = Type.Object({
  mode: DeliveryModeSchema,
  branch: Type.String(),
  commit_sha: Type.Union([Type.String(), Type.Null()]),
  pr_url: Type.Union([Type.String(), Type.Null()]),
  pr_number: Type.Union([Type.Integer(), Type.Null()]),
  compare_url: Type.Union([Type.String(), Type.Null()]),
  files_new: Type.Integer(),
  files_modified: Type.Integer(),
  files_deleted: Type.Integer(),
  // Convert mode: html_url of the NEW repo the converted tree was pushed to.
  new_repo_url: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

const SessionErrorSchema = Type.Object({
  stage: PartialGenStatusSchema,
  code: Type.String(),
  message: Type.String(),
  retryable: Type.Boolean(),
});

// ---------------------------------------------------------------------------
// Conversion (Web<->App convert mode) value schemas
// ---------------------------------------------------------------------------

const SessionModeSchema = Type.Union([Type.Literal('extend'), Type.Literal('convert')]);

// Mirrors ConversionSpec (src/services/conversion/types.ts). camelCase keys — it
// is persisted verbatim as JSONB and surfaced verbatim on the session response,
// so the FE conversion-setup view reads it as-is. The _EqConversionSpec assertion
// at the bottom fails typecheck if this drifts from the module's ConversionSpec.
const ScreenSpecSchema = Type.Object({
  name: Type.String(),
  layout: Type.String(),
});

const ItemColorSchema = Type.Object({
  name: Type.String(),
  color: Type.String(),
  textColor: Type.Union([Type.String(), Type.Null()]),
});

// The source's own catalogue, carried so a greenfield rebuild seeds the REAL rows
// instead of inventing them. Bounded by MAX_SOURCE_DATA_ITEMS /
// MAX_SOURCE_DATA_BYTES in the spec builder, so the JSONB column stays small.
const SourceDataItemSchema = Type.Object({
  name: Type.String(),
  fields: Type.Record(Type.String(), Type.String()),
});

const SourceDataCollectionSchema = Type.Object({
  name: Type.String(),
  items: Type.Array(SourceDataItemSchema),
});

// The VERBATIM half of the source data: the actual data files, staged into the
// target workspace at `.source/<path>` so the agent transforms real rows instead
// of re-imagining their bodies. Bounded by MAX_SOURCE_DATA_FILES /
// MAX_SOURCE_DATA_FILE_BYTES in the spec builder.
const SourceDataFileSchema = Type.Object({
  path: Type.String(),
  content: Type.String(),
});

// Per-component-role style facts (card/chip/subtitle/shadow), read off the
// source's actual rendered UI rather than inferred from the global palette.
// See DesignPhilosophy.componentStyle in src/services/conversion/types.ts.
const StyleAlignSchema = Type.Union([Type.Literal('left'), Type.Literal('center'), Type.Literal('right')]);

const CardStyleContractSchema = Type.Object({
  backgroundColor: Type.Union([Type.String(), Type.Null()]),
  titleColor: Type.Union([Type.String(), Type.Null()]),
  titleAlign: Type.Union([StyleAlignSchema, Type.Null()]),
  titleBold: Type.Boolean(),
  metaUppercase: Type.Boolean(),
  verticalLayout: Type.Union([Type.Boolean(), Type.Null()]),
});

const ChipStyleContractSchema = Type.Object({
  backgroundColor: Type.Union([Type.String(), Type.Null()]),
  textColor: Type.Union([Type.String(), Type.Null()]),
  radiusPx: Type.Union([Type.Number(), Type.Null()]),
});

const SubtitleStyleContractSchema = Type.Object({
  color: Type.Union([Type.String(), Type.Null()]),
  align: Type.Union([StyleAlignSchema, Type.Null()]),
  underline: Type.Boolean(),
});

// Literal elevation facts (offset/blur/color/hard-flag), not just a free-text
// box-shadow string — see ShadowStyleContract in src/services/conversion/types.ts.
const ShadowStyleContractSchema = Type.Object({
  offsetX: Type.Union([Type.Number(), Type.Null()]),
  offsetY: Type.Union([Type.Number(), Type.Null()]),
  blurPx: Type.Union([Type.Number(), Type.Null()]),
  color: Type.Union([Type.String(), Type.Null()]),
  hard: Type.Boolean(),
  raw: Type.Union([Type.String(), Type.Null()]),
});

// The source's heading/body font pairing — see TypographyStyleContract in
// src/services/conversion/types.ts.
const TypographyStyleContractSchema = Type.Object({
  headingFamily: Type.Union([Type.String(), Type.Null()]),
  bodyFamily: Type.Union([Type.String(), Type.Null()]),
  weightPattern: Type.Union([Type.String(), Type.Null()]),
  substitute: Type.Union([Type.String(), Type.Null()]),
});

const ComponentStyleContractSchema = Type.Object({
  card: Type.Union([CardStyleContractSchema, Type.Null()]),
  chip: Type.Union([ChipStyleContractSchema, Type.Null()]),
  subtitle: Type.Union([SubtitleStyleContractSchema, Type.Null()]),
  shadow: Type.Union([ShadowStyleContractSchema, Type.Null()]),
  // `default: null` — a row persisted before this field existed has no
  // `typography` key at all; same withPersistedSpecDefaults caveat as the rest
  // of this schema (the route MUST run the row through withPersistedSpecDefaults()
  // before serializing it either way).
  typography: Type.Union([TypographyStyleContractSchema, Type.Null()], { default: null }),
});

// One item of persistent, always-rendered UI copy (a banner, an empty-state
// message, a footer disclaimer) — see NotableCopyItem in
// src/services/conversion/types.ts.
const NotableCopyItemSchema = Type.Object({
  label: Type.String(),
  text: Type.String(),
  // `default: null` — a row persisted before this field existed has no
  // `sourcePath` key at all; same withPersistedSpecDefaults caveat as the rest
  // of this schema (the route MUST run the row through withPersistedSpecDefaults()
  // before serializing it either way).
  sourcePath: Type.Union([Type.String(), Type.Null()], { default: null }),
});

const DesignPhilosophySchema = Type.Object({
  palette: Type.Array(Type.String()),
  typography: Type.Union([Type.String(), Type.Null()]),
  styleKeywords: Type.Array(Type.String()),
  spacing: Type.Union([Type.String(), Type.Null()]),
  tone: Type.Union([Type.String(), Type.Null()]),
  primaryColor: Type.Union([Type.String(), Type.Null()]),
  textColor: Type.Union([Type.String(), Type.Null()]),
  backgroundColor: Type.Union([Type.String(), Type.Null()]),
  headerColor: Type.Union([Type.String(), Type.Null()]),
  itemLabelColor: Type.Union([Type.String(), Type.Null()]),
  chipColor: Type.Union([Type.String(), Type.Null()]),
  chipTextColor: Type.Union([Type.String(), Type.Null()]),
  itemColors: Type.Array(ItemColorSchema),
  // A historical row persisted before this field existed has no componentStyle
  // key at all; same withPersistedSpecDefaults caveat as sourceData below —
  // `default` documents the shape but the route MUST run the row through
  // withPersistedSpecDefaults() before serializing it either way.
  componentStyle: ComponentStyleContractSchema,
});

export const ConversionSpecSchema = Type.Object({
  direction: Type.Union([Type.Literal('web-to-app'), Type.Literal('app-to-web')]),
  sourcePlatform: Type.Union([Type.Literal('web'), Type.Literal('mobile')]),
  targetPlatform: Type.Union([Type.Literal('web'), Type.Literal('mobile')]),
  targetScaffold: Type.Union([Type.Literal('web'), Type.Literal('web-db'), Type.Literal('mobile')]),
  sourceStack: Type.String(),
  purpose: Type.String(),
  audience: Type.Union([Type.String(), Type.Null()]),
  keyScreens: Type.Array(Type.String()),
  screens: Type.Array(ScreenSpecSchema),
  componentInventory: Type.Array(Type.String()),
  notableFeatures: Type.Array(Type.String()),
  designPhilosophy: DesignPhilosophySchema,
  // `default: []` is what a row persisted BEFORE this field existed serializes as
  // when the response schema is the plain object; note it does NOT rescue the
  // `Type.Union([ConversionSpecSchema, Type.Null()])` use on SessionResponseSchema —
  // fast-json-stringify picks an anyOf branch by validating `required` first, so a
  // historical conversion_spec must be run through withPersistedSpecDefaults()
  // before it is serialized.
  sourceData: Type.Array(SourceDataCollectionSchema, { default: [] }),
  // Same `default: []` + withPersistedSpecDefaults caveat as sourceData above.
  sourceDataFiles: Type.Array(SourceDataFileSchema, { default: [] }),
  // Same `default: []` + withPersistedSpecDefaults caveat as sourceData above.
  notableCopy: Type.Array(NotableCopyItemSchema, { default: [] }),
  needsData: Type.Boolean(),
  sourceHasNoUi: Type.Boolean(),
  userPrompt: Type.Union([Type.String(), Type.Null()]),
  notes: Type.Union([Type.String(), Type.Null()]),
});
export type ConversionSpecDto = Static<typeof ConversionSpecSchema>;

// ---------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------

// POST /generate/partial/session — create the session + linked project.
export const CreateSessionBodySchema = Type.Object({
  source_repo_full_name: Type.String({ minLength: 1, maxLength: 512 }),
  source_branch: Type.String({ minLength: 1, maxLength: 256 }),
  // Optional stack hint for the surface we will generate (reuses the greenfield
  // vocabulary); the dialogue can still override it.
  tech_preferences: Type.Optional(Type.Union([TechPreferencesSchema, Type.Null()])),
  // Session mode — 'extend' (default, the original partial-gen flow) or 'convert'
  // (Web<->App conversion). Omitted ⇒ 'extend', so existing callers are unchanged.
  mode: Type.Optional(SessionModeSchema),
  // Convert mode: optional extra intent layered onto the conversion prompt.
  user_prompt: Type.Optional(Type.String({ maxLength: 2000 })),
});
export type CreateSessionBody = Static<typeof CreateSessionBodySchema>;

// POST /generate/partial/session/:id/convert-confirm — convert-mode confirm gate.
// Runs the billing preflight and advances analyzed -> scope_confirmed. Carries the
// OPTIONAL user prompt captured at this step (the FE only knows the target platform
// after analyze, so it labels/collects the prompt here); it is folded into the
// stored conversion spec so generation uses it.
export const ConvertConfirmBodySchema = Type.Object({
  user_prompt: Type.Optional(Type.String({ maxLength: 2000 })),
});
export type ConvertConfirmBody = Static<typeof ConvertConfirmBodySchema>;

// POST /generate/partial/analyze/stream (SSE) — clone + analyze a session's repo.
export const AnalyzeStreamBodySchema = Type.Object({
  session_id: Type.String({ minLength: 1 }),
});
export type AnalyzeStreamBody = Static<typeof AnalyzeStreamBodySchema>;

// POST /generate/partial/session/:id/understanding — confirm/edit understanding.
export const UnderstandingBodySchema = Type.Object({
  gap_target: GapTargetSchema,
  understanding_overrides: Type.Optional(
    Type.Union([UnderstandingOverridesSchema, Type.Null()]),
  ),
});
export type UnderstandingBody = Static<typeof UnderstandingBodySchema>;

// POST /generate/partial/session/:id/answers — submit a round of answers.
export const AnswersBodySchema = Type.Object({
  answers: Type.Array(AnswerSchema),
});
export type AnswersBody = Static<typeof AnswersBodySchema>;

// POST /generate/partial/session/:id/confirm — freeze the spec + preflight.
// The spec is assembled server-side from the answers, so the body is empty.
export const ConfirmBodySchema = Type.Object({});
export type ConfirmBody = Static<typeof ConfirmBodySchema>;

// POST /generate/partial/generate/stream (SSE) — run the partial generation.
export const GenerateStreamBodySchema = Type.Object({
  session_id: Type.String({ minLength: 1 }),
});
export type GenerateStreamBody = Static<typeof GenerateStreamBodySchema>;

// POST /generate/partial/deliver — push branch + open PR.
export const DeliverBodySchema = Type.Object({
  session_id: Type.String({ minLength: 1 }),
  pr_title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  pr_body: Type.Optional(Type.String({ maxLength: 50000 })),
});
export type DeliverBody = Static<typeof DeliverBodySchema>;

// ---------------------------------------------------------------------------
// Response schemas
// ---------------------------------------------------------------------------

// POST /generate/partial/session
export const CreateSessionResponseSchema = Type.Object({
  session_id: Type.String(),
  project_id: Type.String(),
  status: PartialGenStatusSchema,
});
export type CreateSessionResponse = Static<typeof CreateSessionResponseSchema>;

// GET /generate/partial/session/:id — the resumable session view.
export const SessionResponseSchema = Type.Object({
  id: Type.String(),
  project_id: Type.String(),
  // Convert-mode fields (migration 037). mode defaults to 'extend'.
  mode: SessionModeSchema,
  user_prompt: Type.Union([Type.String(), Type.Null()]),
  conversion_spec: Type.Union([ConversionSpecSchema, Type.Null()]),
  source_repo_full_name: Type.Union([Type.String(), Type.Null()]),
  source_branch: Type.Union([Type.String(), Type.Null()]),
  base_commit_sha: Type.Union([Type.String(), Type.Null()]),
  status: PartialGenStatusSchema,
  analysis_result: Type.Union([AnalysisResultSchema, Type.Null()]),
  understanding_overrides: Type.Union([UnderstandingOverridesSchema, Type.Null()]),
  gap_target: Type.Union([GapTargetSchema, Type.Null()]),
  questions: Type.Union([Type.Array(QuestionSchema), Type.Null()]),
  answers: Type.Union([Type.Array(AnswerSchema), Type.Null()]),
  confirmed_spec: Type.Union([ConfirmedSpecSchema, Type.Null()]),
  delivery: Type.Union([DeliverySchema, Type.Null()]),
  error: Type.Union([SessionErrorSchema, Type.Null()]),
  generation_id: Type.Union([Type.String(), Type.Null()]),
  // Non-null exactly when the interview has converged (questions:[]) but scope
  // isn't confirmed yet — lets a resumed session render the confirm/summary
  // view instead of a broken-looking "Round 1 · 0 questions" (BACKEND.md
  // entry 17 / UX-AUDIT P1-35). Same structured shape as spec_summary above
  // so the FE's existing confirm-view renderer works unchanged.
  converged_summary: Type.Union([SpecSummarySchema, Type.Null()]),
  created_at: Type.String(),
  updated_at: Type.String(),
});
export type SessionResponse = Static<typeof SessionResponseSchema>;

// POST /understanding + POST /answers — the next questions OR the assembled spec.
export const InterviewStepResponseSchema = Type.Object({
  status: PartialGenStatusSchema,
  questions: Type.Optional(Type.Array(QuestionSchema)),
  spec_summary: Type.Optional(SpecSummarySchema),
  done: Type.Boolean(),
});
export type InterviewStepResponse = Static<typeof InterviewStepResponseSchema>;

// POST /confirm — the frozen spec summary + the preflighted credit estimate.
export const ConfirmResponseSchema = Type.Object({
  status: PartialGenStatusSchema,
  spec_summary: SpecSummarySchema,
  estimated_credits: Type.Number(),
});
export type ConfirmResponse = Static<typeof ConfirmResponseSchema>;

// POST /convert-confirm — convert mode has no spec summary (no Q&A); just the
// advanced status + the preflighted estimate.
export const ConvertConfirmResponseSchema = Type.Object({
  status: PartialGenStatusSchema,
  estimated_credits: Type.Number(),
});
export type ConvertConfirmResponse = Static<typeof ConvertConfirmResponseSchema>;

// POST /deliver — the resulting branch/PR.
export const DeliverResponseSchema = Type.Object({
  status: PartialGenStatusSchema,
  delivery: DeliverySchema,
});
export type DeliverResponse = Static<typeof DeliverResponseSchema>;

// ---------------------------------------------------------------------------
// Compile-time alignment: each DTO Static type must equal its internal type.
// (Exact-equality check; fails typecheck on any structural drift.)
// ---------------------------------------------------------------------------

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;

type _EqAnalysisResult = Expect<Equals<AnalysisResultDto, AnalysisResult>>;
type _EqQuestion = Expect<Equals<QuestionDto, Question>>;
type _EqSpecSummary = Expect<Equals<SpecSummaryDto, SpecSummary>>;
type _EqGapTarget = Expect<Equals<Static<typeof GapTargetSchema>, GapTarget>>;
type _EqAnswer = Expect<Equals<Static<typeof AnswerSchema>, Answer>>;
type _EqUnderstandingOverrides = Expect<
  Equals<Static<typeof UnderstandingOverridesSchema>, UnderstandingOverrides>
>;
type _EqConfirmedSpec = Expect<Equals<Static<typeof ConfirmedSpecSchema>, ConfirmedSpec>>;
type _EqDelivery = Expect<Equals<Static<typeof DeliverySchema>, Delivery>>;
type _EqSessionError = Expect<Equals<Static<typeof SessionErrorSchema>, SessionError>>;
type _EqPartialGenStatus = Expect<Equals<Static<typeof PartialGenStatusSchema>, PartialGenStatus>>;
type _EqSessionMode = Expect<Equals<Static<typeof SessionModeSchema>, SessionMode>>;
type _EqConversionSpec = Expect<Equals<ConversionSpecDto, ConversionSpec>>;
