// Internal types for the Partial App Generation domain.
// DB row shapes + the JSONB payload shapes they carry. Non-API (the HTTP
// boundary uses the TypeBox DTOs in partial-gen.dto.ts).
//
// Data contract: backendV2/context.md §9-§10; design plan §72-§79 (dialogue)
// and §100-§108 (AnalysisResult). Mirrors the project.types.ts style
// (snake_case columns, `*_Row` interfaces, JSONB columns as typed objects).

import type { ConversionSpec } from '../../conversion/index.js';

// ─── Session state machine ────────────────────────────────────────────────────
// created → analyzing → analyzed → understanding_confirmed → interviewing →
//   scope_confirmed → generating → generated → delivering → delivered
// plus the terminal failure/cancel states.
export type PartialGenStatus =
    | 'created'
    | 'analyzing'
    | 'analyzed'
    | 'understanding_confirmed'
    | 'interviewing'
    | 'scope_confirmed'
    | 'generating'
    | 'generated'
    | 'delivering'
    | 'delivered'
    | 'analysis_failed'
    | 'generation_failed'
    | 'delivery_failed'
    | 'cancelled';

/**
 * Session mode. 'extend' (default) is the original partial-gen flow: build the
 * missing complementary half and PR it back onto the SAME repo. 'convert' is the
 * Web<->App conversion flow: regenerate the SAME product natively in the OTHER
 * stack (website -> React Native app, or app -> website) into a NEW repo. Convert
 * skips the extend Q&A interview (submitUnderstanding/submitAnswers/confirmScope
 * are 409 for convert) and uses convert-confirm + conversion_spec instead.
 */
export type SessionMode = 'extend' | 'convert';

/** The surface the user wants generated into their existing repo. Maps 1:1 to
 *  Anton's `partial_scope` (web_frontend→frontend_only, web_backend→backend_only,
 *  admin_panel|module→structural). Mobile is added in M3.
 *
 *  `mobile_backend` is the mirror of `mobile_app`: the repo IS an Expo/React
 *  Native app with no persistence, and the missing half is the companion API
 *  server. It routes to the MOBILE (dax) lane on purpose — that keeps the cloned
 *  app at the /app root (single layout) so the `server/` workspace is staged in
 *  place beside it, which is what D1 prescribes. */
export type PartialScope =
    | 'web_frontend'
    | 'web_backend'
    | 'mobile_app'
    | 'mobile_backend'
    | 'admin_panel'
    | 'module';

// ─── AnalysisResult (Subsystem A output; analysis_result JSONB) ────────────────

export interface StackInfo {
    languages: string[];
    frameworks: string[];
    package_manager: string | null;
    database: string | null;
    styling: string | null;
    deploy_target: string | null;
    /** 0..1 — overall confidence in the detected stack. */
    confidence: number;
}

export type WorkspaceKind = 'frontend' | 'backend' | 'mobile' | 'fullstack' | 'unknown';

export interface Workspace {
    path: string;
    kind: WorkspaceKind;
    framework: string | null;
}

export interface RouteInfo {
    method: string;
    path: string;
    handler_ref: string | null;
}

export interface ClientCall {
    method: string;
    path: string;
    source_ref: string | null;
}

export interface DbTable {
    table: string;
    columns: string[];
}

export interface AuthInfo {
    scheme: string;
    ref: string | null;
}

/** What the repo already contains (the static/runtime inventory). */
export interface PresentInventory {
    routes: RouteInfo[];
    client_calls: ClientCall[];
    db_schema: DbTable[];
    auth: AuthInfo | null;
    modules: string[];
}

/** A ranked suggested completion ("No frontend — build a UI for these endpoints"). */
export interface MissingItem {
    kind: PartialScope;
    summary: string;
    /** 0..1 — confidence this is a real, wanted gap. */
    confidence: number;
    rationale: string;
}

export type RuntimeHealthStatus = 'up' | 'down' | 'unknown';

export interface RuntimeHealth {
    service: string;
    url: string | null;
    status: RuntimeHealthStatus;
    http_status: number | null;
}

/** Degraded-safe: in M1 (static-only) `ran=false`, `reason='static-only (M1)'`. */
export interface RuntimeInfo {
    ran: boolean;
    reason?: string;
    services_started: string[];
    health: RuntimeHealth[];
}

export type ProjectType =
    | 'frontend'
    | 'backend'
    | 'fullstack'
    | 'monorepo'
    | 'mobile'
    | 'unknown';

export interface AnalysisResult {
    stack: StackInfo;
    project_type: ProjectType;
    workspaces: Workspace[];
    present: PresentInventory;
    missing: MissingItem[];
    runtime: RuntimeInfo;
}

// ─── Understanding panel overrides (understanding_overrides JSONB) ─────────────
// User corrections to the detected AnalysisResult; the planner folds these over
// the analysis before deriving questions.
export interface UnderstandingOverrides {
    stack?: Partial<StackInfo>;
    project_type?: ProjectType;
    /** Free-form per-field corrections, keyed by a dotted field path. */
    corrections?: Record<string, string>;
}

// ─── The chosen gap (gap_target JSONB) ────────────────────────────────────────
export interface GapTarget {
    kind: PartialScope;
    /** Human description of the surface to build. */
    summary: string;
    /** For `kind='module'`: the named module/seam to integrate. */
    module_spec: string | null;
}

// ─── Requirements dialogue (slots / questions / answers / spec) ────────────────

export type SlotAnswerType = 'text' | 'single_select' | 'multi_select' | 'boolean';

export interface SlotOption {
    value: string;
    label: string;
}

/** A primitive answer value. multi_select → string[]; boolean → boolean. */
export type SlotValue = string | string[] | boolean;

/** An instantiated slot: a catalog slot after pre-fill from the AnalysisResult. */
export interface Slot {
    id: string;
    prompt_template: string;
    answer_type: SlotAnswerType;
    required: boolean;
    options?: SlotOption[];
    inferred_value: SlotValue | null;
    /** 0..1 — confidence in the pre-filled inferred_value. */
    inference_confidence: number;
    /** 0..1 — information gain: does answering change generated code? */
    gain: number;
}

/** A planner-selected, LLM-phrased question shown to the user. */
export interface Question {
    slot_id: string;
    question: string;
    /** Why we're asking (shown under the question). */
    why: string;
    answer_type: SlotAnswerType;
    options?: SlotOption[];
    inferred_default: SlotValue | null;
    required: boolean;
    /** Tightly-coupled questions sharing a group_id render on one page. */
    group_id: string | null;
}

export interface Answer {
    slot_id: string;
    value: SlotValue | null;
    /** Skip → recorded as a flagged assumption at confirm. */
    skipped: boolean;
}

/** Plain-language confirm-gate summary (will build / modify / assumptions / cost). */
export interface SpecSummary {
    will_build: string[];
    will_modify: string[];
    assumptions: string[];
    estimated_credits: number;
}

/** The frozen, structured spec fed to the engines (confirmed_spec JSONB). */
export interface ConfirmedSpec {
    gap_target: GapTarget;
    partial_scope: PartialScope;
    /** Final resolved value per slot id (skipped slots → null). */
    resolved_slots: Record<string, SlotValue | null>;
    summary: SpecSummary;
    module_spec: string | null;
}

// ─── Delivery (delivery JSONB) ────────────────────────────────────────────────
export type DeliveryMode = 'pull_request' | 'branch_only';

export interface Delivery {
    mode: DeliveryMode;
    branch: string;
    commit_sha: string | null;
    pr_url: string | null;
    pr_number: number | null;
    /** compare/{base}...{branch} link, always available as a fallback. */
    compare_url: string | null;
    files_new: number;
    files_modified: number;
    files_deleted: number;
    /**
     * Convert mode only: the html_url of the NEW repo the converted, different-stack
     * tree was pushed to (extend deliveries PR onto the source repo and leave this
     * unset). Optional so the existing extend delivery construction is unchanged.
     */
    new_repo_url?: string | null;
}

// ─── Error (error JSONB) ──────────────────────────────────────────────────────
export interface SessionError {
    /** The state the session was in when it failed. */
    stage: PartialGenStatus;
    code: string;
    message: string;
    retryable: boolean;
}

// ─── DB row (matches migration 030_create_partial_gen_sessions.sql) ────────────
export interface PartialGenSessionRow {
    id: string;
    user_id: string;
    project_id: string;
    // 'extend' (default) or 'convert' — see SessionMode. Migration 037.
    mode: SessionMode;
    source_repo_full_name: string | null;
    source_branch: string | null;
    base_commit_sha: string | null;
    // Convert mode: the optional extra intent the user typed (migration 037).
    user_prompt: string | null;
    // Convert mode: the derived ConversionSpec, set at analyze, replayed at
    // generate + deliver (migration 037). Null for extend sessions.
    conversion_spec: ConversionSpec | null;
    status: PartialGenStatus;
    analysis_result: AnalysisResult | null;
    understanding_overrides: UnderstandingOverrides | null;
    gap_target: GapTarget | null;
    questions: Question[] | null;
    answers: Answer[] | null;
    confirmed_spec: ConfirmedSpec | null;
    delivery: Delivery | null;
    error: SessionError | null;
    generation_id: string | null;
    // Set the moment the interview converges (questions:[] with a real spec
    // summary), cleared if the interview reopens for another round. Lets a
    // resumed 'interviewing' session distinguish "converged, awaiting confirm"
    // from "broken, 0 questions" (BACKEND.md entry 17). Same structured shape
    // as the transient InterviewStepResponse/ConfirmResponse spec_summary so
    // the FE can reuse its confirm-view renderer verbatim.
    converged_spec_summary: SpecSummary | null;
    created_at: Date;
    updated_at: Date;
}
