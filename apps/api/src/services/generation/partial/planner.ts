// Question planner for the requirements dialogue (the feature centerpiece).
//
// TWO parts, deliberately separated so the decision logic is deterministic and
// unit-testable while the natural-language phrasing is isolated behind an
// injectable, LLM-backed step:
//
//   • PURE CORE (no I/O): `selectSlots` instantiates the gap's slot catalog
//     against the (override-folded) AnalysisResult, pre-fills, and SELECTS which
//     slots to ask — required-low-confidence ∪ high-gain-low-confidence — ranked
//     by gain×(1−confidence), capped at a budget, with tightly-coupled slots
//     grouped. `assembleSpec` resolves answers → ConfirmedSpec + a plain-language
//     SpecSummary. Both are pure functions: same inputs → same output.
//
//   • PHRASING (one ~small LLM call): a `QuestionPhraser` turns each selected
//     Slot into a grounded question + "why", referencing real detected facts. It
//     NEVER invents slots, options, or defaults — those come from the pure core.
//     `templatePhraser` is a deterministic fallback used in tests and whenever the
//     LLM is unavailable; `createLlmPhraser` wraps openrouter.client.
//
// Invariants enforced here:
//   - no OVER-asking: budget cap + the askability gate (skip confident slots).
//   - no UNDER-asking: a required slot is never silently defaulted — it is either
//     asked (low confidence) or its inferred default is surfaced as an explicit
//     assumption at the confirm gate (high confidence).
//   - skip → recorded as a flagged assumption in the spec.
//   - early-exit: when every required slot is high-confidence, no questions are
//     produced and the caller proceeds straight to the confirm gate.

import type {
    AnalysisResult,
    Answer,
    ConfirmedSpec,
    GapTarget,
    PartialScope,
    Question,
    Slot,
    SlotValue,
    SpecSummary,
    UnderstandingOverrides,
} from '../types/partial-gen.types.js';
import { chatCompletions, type RecordedUsage, type UsageLogger } from '../openrouter.client.js';
import { instantiateSlot, slotsForGap } from './slots.js';

/** Default number of questions to ask per interview round. */
export const DEFAULT_QUESTION_BUDGET = 5;
/** Hard ceiling on questions per round (over-asking guard). */
export const MAX_QUESTION_BUDGET = 8;
/** A pre-fill at or above this confidence is trusted (not asked). */
export const CONFIDENCE_THRESHOLD = 0.7;
/** An optional slot is worth a question only if its gain is at least this high. */
export const HIGH_GAIN_THRESHOLD = 0.7;

/**
 * D1 — every generated backend is the SAME stack, so the confirm-gate summary
 * states it as a fact instead of echoing a stack question we no longer ask.
 */
const COMPANION_BACKEND_LINE =
    'A `server/` API workspace (Fastify + TypeScript + Drizzle ORM + Postgres), live on its own URL.';

// Tightly-coupled slots that should render on one page (shared group_id).
// (The old backend_language/backend_framework pair is gone — D1 fixes the stack.)
const COUPLED_GROUPS: Record<string, string> = {
    frontend_framework: 'frontend_stack',
    styling: 'frontend_stack',
    data_entities: 'backend_shape',
    auth: 'backend_shape',
};

function groupIdFor(slotId: string): string | null {
    return COUPLED_GROUPS[slotId] ?? null;
}

function clampBudget(budget: number | undefined): number {
    if (budget === undefined || !Number.isFinite(budget)) return DEFAULT_QUESTION_BUDGET;
    return Math.max(1, Math.min(MAX_QUESTION_BUDGET, Math.floor(budget)));
}

/** Ranking weight: high gain + low confidence ⇒ most worth asking. */
function priority(s: Slot): number {
    return s.gain * (1 - s.inference_confidence);
}

/** Deterministic comparator: priority desc, then slot id asc (stable tiebreak). */
function byPriorityThenId(a: Slot, b: Slot): number {
    const pa = priority(a);
    const pb = priority(b);
    if (pb !== pa) return pb - pa;
    return a.id < b.id ? -1 : 1;
}

/** Fold the user's understanding-panel corrections over the detected analysis. */
function applyOverrides(analysis: AnalysisResult, overrides: UnderstandingOverrides | null): AnalysisResult {
    if (!overrides) return analysis;
    return {
        ...analysis,
        ...(overrides.project_type ? { project_type: overrides.project_type } : {}),
        stack: { ...analysis.stack, ...(overrides.stack ?? {}) },
    };
}

/** The chosen gap; defaults to the top-ranked detected gap when none is given. */
function resolveGap(analysis: AnalysisResult, gap: GapTarget | undefined): GapTarget {
    if (gap) return gap;
    const top = analysis.missing[0];
    const kind: PartialScope = top?.kind ?? 'web_frontend';
    return { kind, summary: top?.summary ?? '', module_spec: null };
}

export interface SelectOptions {
    gap?: GapTarget;
    budget?: number;
}

export interface Selection {
    gap: GapTarget;
    /**
     * The analysis the slots were pre-filled from — i.e. WITH the user's
     * understanding-panel corrections folded in. Callers must phrase questions
     * against this, not the raw analysis, or the question text contradicts the
     * correction the user just made.
     */
    analysis: AnalysisResult;
    /** Every instantiated catalog slot for the gap (pre-filled). */
    allSlots: Slot[];
    /** The slots chosen to ask this round, in display order. */
    selected: Slot[];
}

/**
 * PURE selection core. Deterministic: instantiate the gap's slots against the
 * override-folded analysis, drop already-answered slots, then select the askable
 * set under the budget. Required-low-confidence slots are always included (never
 * silently defaulted); high-gain-low-confidence optional slots fill the rest.
 */
export function selectSlots(
    analysis: AnalysisResult,
    overrides: UnderstandingOverrides | null,
    answers: Answer[],
    opts: SelectOptions = {},
): Selection {
    const effective = applyOverrides(analysis, overrides);
    const gap = resolveGap(effective, opts.gap);
    const defs = slotsForGap(gap.kind);
    const allSlots = defs.map((d) => instantiateSlot(d, effective));

    // A slot already answered (or explicitly skipped) is not re-asked.
    const addressed = new Set(answers.filter((a) => a.skipped || a.value !== null).map((a) => a.slot_id));
    const open = allSlots.filter((s) => !addressed.has(s.id));

    const lowConfidence = (s: Slot): boolean => s.inference_confidence < CONFIDENCE_THRESHOLD;
    const askable = open.filter(
        (s) => lowConfidence(s) && (s.required || s.gain >= HIGH_GAIN_THRESHOLD),
    );

    const requiredAskable = askable.filter((s) => s.required).sort(byPriorityThenId);
    const optionalAskable = askable.filter((s) => !s.required).sort(byPriorityThenId);

    const cap = clampBudget(opts.budget);
    // Required slots are always asked (no under-asking); optional slots fill the
    // remaining budget. Final order is by priority for a sensible question flow.
    const optionalRoom = Math.max(0, cap - requiredAskable.length);
    const selected = [...requiredAskable, ...optionalAskable.slice(0, optionalRoom)].sort(byPriorityThenId);

    return { gap, analysis: effective, allSlots, selected };
}

// ── Phrasing ──────────────────────────────────────────────────────────────────

export interface PhraseContext {
    analysis: AnalysisResult;
    gap: GapTarget;
}

export interface PhrasedQuestion {
    question: string;
    why: string;
}

/** Turns selected slots into grounded question text. One batch call. */
export interface QuestionPhraser {
    phrase(slots: Slot[], ctx: PhraseContext): Promise<Map<string, PhrasedQuestion>>;
}

function formatValue(v: SlotValue | null): string {
    if (v === null) return 'none';
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (Array.isArray(v)) return v.length > 0 ? v.join(', ') : 'none';
    return v;
}

function stackDesc(a: AnalysisResult): string {
    return a.stack.frameworks[0] ?? a.stack.languages[0] ?? 'existing';
}

/** Deterministic grounded "why" per slot — the fallback / test phrasing. */
function defaultWhy(slot: Slot, ctx: PhraseContext): string {
    const a = ctx.analysis;
    switch (slot.id) {
        case 'frontend_framework':
            return `You have a ${stackDesc(a)} backend but no frontend — this picks the UI framework to build it with.`;
        case 'styling':
            return 'Sets the visual styling approach for the generated UI.';
        case 'screens': {
            const screens = (slot.options ?? []).map((o) => o.label);
            return screens.length > 0
                ? `Detected backend resources (${screens.join(', ')}) — these map to the screens to build.`
                : 'No resources were detected, so tell me which screens the frontend should have.';
        }
        case 'auth_ui':
            return a.present.auth
                ? `Your backend already uses ${a.present.auth.scheme} auth — I can wire login + protected routes to it.`
                : 'Decides whether to scaffold login and protected routes.';
        case 'design_source':
            return 'Match an existing Figma design, or generate a clean default UI.';
        case 'endpoints': {
            const eps = (slot.options ?? []).map((o) => o.label);
            return eps.length > 0
                ? `Your frontend already calls ${eps.join(', ')} — the backend will implement these endpoints.`
                : 'Which API endpoints should the backend expose?';
        }
        // The stack is FIXED (D1: Fastify + Drizzle + Postgres), so the "why" here
        // is about the SHAPE of the data, not about picking a database.
        case 'data_entities': {
            const guesses = (slot.options ?? []).map((o) => o.label);
            return guesses.length > 0
                ? `From your ${stackDesc(a)} code I inferred ${guesses.join(', ')} — these become the database tables.`
                : `I could not infer what your ${stackDesc(a)} code stores — name the things that need to be saved.`;
        }
        case 'auth':
            return 'Decides whether the API issues tokens and scopes data per user.';
        case 'screens_to_wire': {
            const screens = (slot.options ?? []).map((o) => o.label);
            return screens.length > 0
                ? `These screens hold data locally today (${screens.join(', ')}) — the PR rewires the ones you pick.`
                : 'Tell me which screens should read and write through the new API.';
        }
        case 'offline_behaviour':
            return 'Decides whether the app requires a connection or shows the last-loaded data.';
        case 'integrations':
            return 'Server-side features that need real dependencies (uploads, email, payments, push).';
        default:
            return 'Helps tailor what gets generated.';
    }
}

/** Deterministic phraser: question = the slot template; why = grounded fallback. */
export const templatePhraser: QuestionPhraser = {
    phrase(slots: Slot[], ctx: PhraseContext): Promise<Map<string, PhrasedQuestion>> {
        const out = new Map<string, PhrasedQuestion>();
        for (const s of slots) {
            out.set(s.id, { question: s.prompt_template, why: defaultWhy(s, ctx) });
        }
        return Promise.resolve(out);
    },
};

export interface LlmPhraserDeps {
    apiKey: string;
    model: string;
    appUrl: string;
    timeoutMs: number;
    log?: UsageLogger | undefined;
    /**
     * Report this call's tokens and cost to the `llm_call_events` ledger. Absent
     * ⇒ unreported, the pre-existing behaviour, under which the partial-gen
     * interview's question-phrasing call was invisible to every per-generation
     * cost the product displayed.
     */
    onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

const PHRASER_SYSTEM_PROMPT =
    'You phrase setup questions for a code-generation requirements interview. ' +
    'You are given the analyzed codebase facts and a list of slots to ask about. ' +
    'For EACH slot, write a single, friendly question grounded in the real detected facts, ' +
    'and a one-sentence "why" explaining what it affects. ' +
    'Do NOT invent slots, options, or defaults; only rephrase the slots given. ' +
    'Reply with ONLY a JSON array: [{"slot_id":"...","question":"...","why":"..."}]. No markdown.';

interface PhraserReplyItem {
    slot_id?: unknown;
    question?: unknown;
    why?: unknown;
}

function stripFences(text: string): string {
    return text
        .replace(/^\s*```(?:json)?\s*/i, '')
        .replace(/\s*```\s*$/i, '')
        .trim();
}

function buildPhraserUserMessage(slots: Slot[], ctx: PhraseContext): string {
    const a = ctx.analysis;
    const facts = {
        gap: ctx.gap.kind,
        gap_summary: ctx.gap.summary,
        module_spec: ctx.gap.module_spec,
        languages: a.stack.languages,
        frameworks: a.stack.frameworks,
        database: a.stack.database,
        auth: a.present.auth?.scheme ?? null,
        routes: a.present.routes.slice(0, 12).map((r) => `${r.method} ${r.path}`),
        client_calls: a.present.client_calls.slice(0, 12).map((c) => `${c.method} ${c.path}`),
        tables: a.present.db_schema.map((t) => t.table),
    };
    const slotList = slots.map((s) => ({
        slot_id: s.id,
        topic: s.prompt_template,
        answer_type: s.answer_type,
        options: (s.options ?? []).map((o) => o.label),
        inferred_default: s.inferred_value,
    }));
    // BUG B: the user's own free-text ask (gap.module_spec) used to be dropped
    // silently once it left the understanding panel — it never reached the
    // interview phrasing prompt at all, so a smaller/different ask than the
    // analyzer's suggested scope card (e.g. "just add a simple About page")
    // was never honored by the Q&A. Quote it explicitly when present so the
    // phrased questions are shaped by it, whatever the gap kind.
    const userAskNote = ctx.gap.module_spec
        ? `\n\nThe user specifically asked for: "${ctx.gap.module_spec}" — the interview and any generated scope should honor this even if it doesn't fit the analyzer's suggested scope cards.`
        : '';
    return `Codebase facts:\n${JSON.stringify(facts)}\n\nSlots to phrase:\n${JSON.stringify(slotList)}${userAskNote}`;
}

/**
 * LLM-backed phraser: one chat call phrases every selected slot. Robust by
 * design — any failure (network, bad JSON, missing slot) falls back to the
 * deterministic template phrasing so the interview never blocks on the LLM.
 */
export function createLlmPhraser(deps: LlmPhraserDeps): QuestionPhraser {
    return {
        async phrase(slots: Slot[], ctx: PhraseContext): Promise<Map<string, PhrasedQuestion>> {
            const fallback = await templatePhraser.phrase(slots, ctx);
            if (slots.length === 0) return fallback;
            try {
                const res = await chatCompletions({
                    systemPrompt: PHRASER_SYSTEM_PROMPT,
                    userPrompt: buildPhraserUserMessage(slots, ctx),
                    apiKey: deps.apiKey,
                    model: deps.model,
                    maxTokens: 600,
                    temperature: 0.2,
                    timeoutMs: deps.timeoutMs,
                    appUrl: deps.appUrl,
                    caller: 'partial_gen_phraser',
                    log: deps.log,
                    onUsage: deps.onUsage,
                });
                const parsed: unknown = JSON.parse(stripFences(res.text));
                if (!Array.isArray(parsed)) return fallback;
                const out = new Map<string, PhrasedQuestion>(fallback);
                for (const raw of parsed) {
                    const item = raw as PhraserReplyItem;
                    if (
                        typeof item.slot_id === 'string' &&
                        typeof item.question === 'string' &&
                        item.question.trim().length > 0 &&
                        out.has(item.slot_id)
                    ) {
                        const why = typeof item.why === 'string' && item.why.trim().length > 0
                            ? item.why.trim()
                            : (fallback.get(item.slot_id)?.why ?? '');
                        out.set(item.slot_id, { question: item.question.trim(), why });
                    }
                }
                return out;
            } catch {
                // Never block the interview on a phrasing failure.
                return fallback;
            }
        },
    };
}

// ── Plan (select + phrase) ──────────────────────────────────────────────────────

export interface PlanOptions extends SelectOptions {
    phraser?: QuestionPhraser;
}

function toQuestion(slot: Slot, phrased: PhrasedQuestion): Question {
    const group = groupIdFor(slot.id);
    return {
        slot_id: slot.id,
        question: phrased.question,
        why: phrased.why,
        answer_type: slot.answer_type,
        ...(slot.options ? { options: slot.options } : {}),
        inferred_default: slot.inferred_value,
        required: slot.required,
        group_id: group,
    };
}

/**
 * Plan the next interview round: select slots (pure) then phrase them. Returns
 * an empty array on early-exit (no askable slots → go straight to confirm).
 */
export async function planQuestions(
    analysis: AnalysisResult,
    overrides: UnderstandingOverrides | null,
    answers: Answer[],
    opts: PlanOptions = {},
): Promise<Question[]> {
    // `effective` is the OVERRIDE-FOLDED analysis. Phrasing used the raw `analysis`
    // here, so a user who corrected the detected stack in the understanding panel
    // still got questions grounded in what we originally (mis)detected.
    const { gap, analysis: effective, selected } = selectSlots(analysis, overrides, answers, opts);
    if (selected.length === 0) return [];
    const phraser = opts.phraser ?? templatePhraser;
    const ctx: PhraseContext = { analysis: effective, gap };
    const phrasedMap = await phraser.phrase(selected, ctx);
    return selected.map((s) => {
        const phrased = phrasedMap.get(s.id) ?? { question: s.prompt_template, why: defaultWhy(s, ctx) };
        return toQuestion(s, phrased);
    });
}

// ── Spec assembly ───────────────────────────────────────────────────────────────

export interface AssembleSpecInput {
    analysis: AnalysisResult;
    overrides: UnderstandingOverrides | null;
    gap: GapTarget;
    answers: Answer[];
    /** Pre-computed cost estimate (billing computes this elsewhere). */
    estimatedCredits?: number;
}

function humanSlotName(slotId: string): string {
    return slotId.replace(/_/g, ' ');
}

/**
 * Freeze the dialogue into a ConfirmedSpec + plain-language SpecSummary. Every
 * slot resolves from an explicit answer when present, otherwise from its inferred
 * default — and any default-derived value is surfaced as an assumption so a
 * required slot is never silently defaulted.
 */
export function assembleSpec(input: AssembleSpecInput): ConfirmedSpec {
    const effective = applyOverrides(input.analysis, input.overrides);
    const defs = slotsForGap(input.gap.kind);
    const slots = defs.map((d) => instantiateSlot(d, effective));
    const answerById = new Map(input.answers.map((a) => [a.slot_id, a]));

    const resolved: Record<string, SlotValue | null> = {};
    const assumptions: string[] = [];

    for (const slot of slots) {
        const ans = answerById.get(slot.id);
        if (ans && !ans.skipped && ans.value !== null) {
            resolved[slot.id] = ans.value;
            continue;
        }
        // Falls back to the inferred default — surface it so it isn't silent.
        resolved[slot.id] = slot.inferred_value;
        if (ans && ans.skipped) {
            assumptions.push(`You skipped "${humanSlotName(slot.id)}" — assuming ${formatValue(slot.inferred_value)}.`);
        } else {
            assumptions.push(`Using the detected default for "${humanSlotName(slot.id)}": ${formatValue(slot.inferred_value)}.`);
        }
    }

    // Train #27 — an admin_panel gap is wired into the app's OWN existing
    // database (see buildExistingCodeContext), not the D1 generated-backend
    // stack (Postgres/Drizzle), which only ever covers the web_backend/
    // mobile_backend companion-backend gaps. Surface this BEFORE the user
    // spends credits, honestly, rather than silently building against the
    // wrong (or no) database.
    if (input.gap.kind === 'admin_panel') {
        const db = effective.stack.database;
        if (db && db !== 'postgresql') {
            assumptions.push(
                `Your existing database is ${db}, not Postgres — the admin panel will be wired to ` +
                    `your existing ${db} connection in place. A separate hosted Postgres-backed panel ` +
                    'is not available for this stack yet.',
            );
        } else if (!db) {
            assumptions.push(
                'No existing database was detected — confirm how the app already persists data ' +
                    'before generating the admin panel.',
            );
        }
    }

    const summary: SpecSummary = {
        will_build: buildWillBuild(input.gap, resolved),
        will_modify: buildWillModify(input.gap, effective),
        assumptions,
        estimated_credits: input.estimatedCredits ?? 0,
    };

    return {
        gap_target: input.gap,
        partial_scope: input.gap.kind,
        resolved_slots: resolved,
        summary,
        module_spec: input.gap.module_spec,
    };
}

function buildWillBuild(gap: GapTarget, resolved: Record<string, SlotValue | null>): string[] {
    const out = willBuildLines(gap, resolved);
    // Defensive: a scope whose branch produced nothing still gets one line.
    if (out.length === 0) out.push(gap.summary || 'Build the requested surface.');
    // BUG B: `willBuildLines` only folds `gap.module_spec` into its own text
    // for kind==='module' — every other kind silently dropped the user's own
    // free-text ask from the confirm-gate summary, even though it DID reach
    // the codegen prompt (pipeline.service.ts). Surface it here too so a
    // smaller/different ask than the selected scope card is never silently
    // absorbed into a generic "will build" line.
    if (gap.module_spec && gap.kind !== 'module') {
        out.unshift(`Per your request: ${gap.module_spec}`);
    }
    return out;
}

/**
 * Per-scope "what we will build" lines. An EXHAUSTIVE switch with no `default`
 * on purpose: the previous if/else chain fell through to a generic one-liner, so
 * a newly-added PartialScope silently shipped a useless confirm-gate summary
 * instead of failing the build. Adding a scope now breaks typecheck here.
 */
function willBuildLines(gap: GapTarget, resolved: Record<string, SlotValue | null>): string[] {
    const out: string[] = [];
    switch (gap.kind) {
        case 'web_frontend': {
            const fw = formatValue(resolved['frontend_framework'] ?? null);
            const styling = formatValue(resolved['styling'] ?? null);
            out.push(`A new ${fw} frontend styled with ${styling}.`);
            const screens = resolved['screens'];
            if (Array.isArray(screens) && screens.length > 0) out.push(`Screens: ${screens.join(', ')}.`);
            if (resolved['auth_ui'] === true) out.push('Login and protected routes wired to the existing auth.');
            return out;
        }
        case 'web_backend': {
            out.push(COMPANION_BACKEND_LINE);
            const eps = resolved['endpoints'];
            if (Array.isArray(eps) && eps.length > 0) out.push(`Endpoints: ${eps.join(', ')}.`);
            const entities = resolved['data_entities'];
            if (Array.isArray(entities) && entities.length > 0) out.push(`Tables: ${entities.join(', ')}.`);
            if (resolved['auth'] === true) out.push('Email + password accounts with token auth on the API.');
            const integrations = resolved['integrations'];
            if (Array.isArray(integrations) && integrations.length > 0) {
                out.push(`Integrations: ${integrations.join(', ')}.`);
            }
            return out;
        }
        case 'mobile_app': {
            const fw = formatValue(resolved['mobile_framework'] ?? null);
            out.push(`A new ${fw} mobile app.`);
            const screens = resolved['screens'];
            if (Array.isArray(screens) && screens.length > 0) out.push(`Screens: ${screens.join(', ')}.`);
            if (resolved['auth_ui'] === true) out.push('Login and protected screens wired to the existing auth.');
            const nav = resolved['navigation'];
            if (nav) out.push(`${formatValue(nav)} navigation.`);
            return out;
        }
        case 'mobile_backend': {
            out.push(COMPANION_BACKEND_LINE);
            const entities = resolved['data_entities'];
            if (Array.isArray(entities) && entities.length > 0) out.push(`Tables: ${entities.join(', ')}.`);
            if (resolved['auth'] === true) out.push('Email + password accounts so each user sees only their own data.');
            const offline = resolved['offline_behaviour'];
            if (offline) out.push(`Offline: ${formatValue(offline)}.`);
            const integrations = resolved['integrations'];
            if (Array.isArray(integrations) && integrations.length > 0) {
                out.push(`Integrations: ${integrations.join(', ')}.`);
            }
            return out;
        }
        case 'admin_panel': {
            out.push('An admin panel mounted at /admin, reusing the existing auth.');
            const resources = resolved['resources'];
            if (Array.isArray(resources) && resources.length > 0) out.push(`Manages: ${resources.join(', ')}.`);
            const actions = resolved['actions'];
            if (Array.isArray(actions) && actions.length > 0) out.push(`Actions: ${actions.join(', ')}.`);
            const role = resolved['role_model'];
            if (role) out.push(`Access: ${formatValue(role)}.`);
            return out;
        }
        case 'module': {
            out.push(gap.module_spec ? `A new module: ${gap.module_spec}.` : 'A new self-contained module.');
            const surface = resolved['module_surface'];
            if (surface) out.push(`${formatValue(surface)} surface.`);
            const seam = resolved['integration_seam'];
            if (seam) out.push(`Integrated at: ${formatValue(seam)}.`);
            return out;
        }
    }
}

/**
 * Per-scope "what we will touch in your repo" lines. Exhaustive switch, no
 * `default` — same silent-fallback hazard as willBuildLines.
 */
function buildWillModify(gap: GapTarget, analysis: AnalysisResult): string[] {
    switch (gap.kind) {
        case 'web_frontend': {
            const facts: string[] = [];
            if (analysis.present.routes.length > 0) facts.push(`${analysis.present.routes.length} existing API routes`);
            if (analysis.present.auth) facts.push(`${analysis.present.auth.scheme} auth`);
            return facts.length > 0 ? [`Integrate with your ${facts.join(' and ')} (no backend changes).`] : ['No existing code is modified.'];
        }
        case 'web_backend':
            // D4 — the PR ships the wiring too, so this is no longer "no frontend
            // changes": mock/local-state calls get replaced with real ones.
            return [
                analysis.present.client_calls.length > 0
                    ? `Serve the ${analysis.present.client_calls.length} endpoints your frontend already calls.`
                    : 'Serve the data your frontend needs.',
                'Rewire your existing pages from mock/local data to real API calls.',
                'Add the backend base URL so a fresh clone points at the live API.',
            ];
        case 'mobile_app': {
            const facts: string[] = [];
            if (analysis.present.routes.length > 0) facts.push(`${analysis.present.routes.length} existing API routes`);
            if (analysis.present.auth) facts.push(`${analysis.present.auth.scheme} auth`);
            return facts.length > 0
                ? [`Wire the mobile app to your ${facts.join(' and ')} (no backend changes).`]
                : ['No existing code is modified.'];
        }
        case 'mobile_backend':
            // D4: pairing C's whole point is that the EXISTING screens stop using
            // local state, so the PR touches the app as well as adding server/.
            return [
                'Add a `server/` workspace to your app repo (your app code stays in place).',
                'Rewire the screens you picked from local state to real API calls.',
                'Add the backend base URL so a fresh clone points at the live API.',
            ];
        case 'admin_panel':
            return analysis.present.auth
                ? [`Reuse your ${analysis.present.auth.scheme} auth and mount under /admin (existing app unchanged).`]
                : ['Mounted under /admin; the existing app is unchanged.'];
        case 'module':
            return ['Integrate the module at the named seam; the rest of the app is unchanged.'];
    }
}
