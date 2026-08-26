// Slot catalog for the requirements dialogue (the feature centerpiece).
//
// Each gap type has a coverage checklist of SlotDefinitions. A SlotDefinition is
// the STATIC spec (id, prompt template, answer type, required|optional, gain) +
// a `prefill(analysis)` that infers a value + confidence from the AnalysisResult.
// The planner (B-M1-14) instantiates each definition against an AnalysisResult to
// produce the runtime Slot (with inferred_value + inference_confidence), then
// selects/ranks which to ask.

import type {
    AnalysisResult,
    PartialScope,
    Slot,
    SlotAnswerType,
    SlotOption,
    SlotValue,
} from '../types/partial-gen.types.js';

export interface SlotPrefill {
    value: SlotValue | null;
    /** 0..1 — confidence in the inferred value. */
    confidence: number;
}

export interface SlotDefinition {
    id: string;
    prompt_template: string;
    answer_type: SlotAnswerType;
    required: boolean;
    /** 0..1 — information gain: does answering change generated code? */
    gain: number;
    /** Fixed options for single/multi_select slots. */
    staticOptions?: SlotOption[];
    /** Options derived from the analysis (e.g. screens from detected routes). */
    dynamicOptions?: (analysis: AnalysisResult) => SlotOption[];
    /** Infer a default value + confidence from the analysis. */
    prefill: (analysis: AnalysisResult) => SlotPrefill;
}

function opt(value: string, label?: string): SlotOption {
    return { value, label: label ?? value };
}

function titleCase(s: string): string {
    return s
        .replace(/[-_/]+/g, ' ')
        .trim()
        .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Instantiate a catalog slot against an AnalysisResult → the runtime Slot. */
export function instantiateSlot(def: SlotDefinition, analysis: AnalysisResult): Slot {
    const { value, confidence } = def.prefill(analysis);
    const options = def.dynamicOptions ? def.dynamicOptions(analysis) : def.staticOptions;
    const clamped = Math.max(0, Math.min(1, Number.isFinite(confidence) ? confidence : 0));
    return {
        id: def.id,
        prompt_template: def.prompt_template,
        answer_type: def.answer_type,
        required: def.required,
        ...(options ? { options } : {}),
        inferred_value: value,
        inference_confidence: Number(clamped.toFixed(2)),
        gain: def.gain,
    };
}

const GENERIC_SEG = new Set(['api', 'v1', 'v2', 'health', 'healthz', 'docs', 'openapi', 'ping', '']);

/** Candidate "screens" for a new frontend = the backend's resources (route
 *  segments + db tables + feature modules), deduped + title-cased. */
function screensFromAnalysis(a: AnalysisResult): string[] {
    const names = new Set<string>();
    for (const r of a.present.routes) {
        const seg = r.path.split('/').filter(Boolean)[0];
        if (seg && !GENERIC_SEG.has(seg.toLowerCase()) && /^[A-Za-z]/.test(seg)) {
            names.add(seg.toLowerCase());
        }
    }
    for (const t of a.present.db_schema) if (t.table) names.add(t.table.toLowerCase());
    for (const m of a.present.modules) names.add(m.toLowerCase());
    return [...names];
}

/** Needed endpoints for a new backend = the frontend's client call paths. */
function endpointsFromClientCalls(a: AnalysisResult): string[] {
    const paths = new Set<string>();
    for (const c of a.present.client_calls) {
        if (!c.path) continue;
        // Normalize an absolute URL down to its path for a tidy endpoint list.
        const p = c.path.startsWith('http') ? `/${c.path.replace(/^https?:\/\/[^/]+\/?/, '')}` : c.path;
        paths.add(p);
    }
    return [...paths];
}

/** Candidate DB entities for a NEW backend: existing tables, feature modules, and
 *  the resource segments of whatever the client already fetches. */
function entitiesFromAnalysis(a: AnalysisResult): string[] {
    const names = new Set<string>(screensFromAnalysis(a));
    for (const c of a.present.client_calls) {
        const path = c.path.replace(/^https?:\/\/[^/]+/i, '');
        for (const seg of path.split('/').filter(Boolean)) {
            // Skip api/v1/... prefixes and path params (:id, [id], {id}, 123).
            if (GENERIC_SEG.has(seg.toLowerCase()) || !/^[A-Za-z][\w-]*$/.test(seg)) continue;
            names.add(seg.toLowerCase());
            break; // the FIRST real segment is the resource
        }
    }
    return [...names];
}

/** Server-side integrations offered for any backend gap (shared, D1: one stack). */
const INTEGRATION_OPTIONS: SlotOption[] = [
    opt('file_uploads', 'File / image uploads'),
    opt('email', 'Transactional email'),
    opt('payments', 'Payments'),
    opt('push', 'Push notifications'),
];

// ── Gap: "missing frontend over existing backend" (web_frontend) ──────────────
export const WEB_FRONTEND_SLOTS: SlotDefinition[] = [
    {
        id: 'frontend_framework',
        prompt_template: 'Which frontend framework should I build the UI with?',
        answer_type: 'single_select',
        required: true,
        gain: 0.9,
        staticOptions: [opt('nextjs', 'Next.js'), opt('react', 'React'), opt('vue', 'Vue'), opt('svelte', 'Svelte'), opt('astro', 'Astro')],
        // Greenfield UI choice — recommend Next.js; a tentative default.
        prefill: () => ({ value: 'nextjs', confidence: 0.6 }),
    },
    {
        id: 'styling',
        prompt_template: 'Which styling approach?',
        answer_type: 'single_select',
        required: false,
        gain: 0.5,
        staticOptions: [opt('tailwind', 'Tailwind CSS'), opt('css_modules', 'CSS Modules'), opt('styled_components', 'styled-components')],
        prefill: () => ({ value: 'tailwind', confidence: 0.7 }),
    },
    {
        id: 'screens',
        prompt_template: 'Which screens should the frontend include?',
        answer_type: 'multi_select',
        required: true,
        gain: 0.85,
        dynamicOptions: (a) => screensFromAnalysis(a).map((n) => opt(n, titleCase(n))),
        // Default = every detected resource; confident when the backend exposed some.
        prefill: (a) => {
            const screens = screensFromAnalysis(a);
            return { value: screens, confidence: screens.length > 0 ? 0.8 : 0.3 };
        },
    },
    {
        id: 'auth_ui',
        prompt_template: 'Build login + protected routes wired to the existing auth?',
        answer_type: 'boolean',
        required: true,
        gain: 0.8,
        // Confident yes when the backend already has an auth scheme.
        prefill: (a) =>
            a.present.auth !== null
                ? { value: true, confidence: 0.85 }
                : { value: false, confidence: 0.5 },
    },
    {
        id: 'design_source',
        prompt_template: 'Match a Figma design, or generate a clean default UI?',
        answer_type: 'single_select',
        required: false,
        gain: 0.4,
        staticOptions: [opt('default', 'Clean default UI'), opt('figma', 'Match a Figma design')],
        prefill: () => ({ value: 'default', confidence: 0.8 }),
    },
];

// ── Gap: "missing backend behind existing frontend" (web_backend) ─────────────
// Under D1 the generated backend is ALWAYS Fastify + TypeScript + Drizzle + Neon
// in a `server/` workspace, so the old backend_language / backend_framework /
// database questions are gone: they were *required, gain 0.9* questions whose
// answers the generator could not honour (pick Django, get Fastify). What remains
// is everything that genuinely changes the generated code.
export const WEB_BACKEND_SLOTS: SlotDefinition[] = [
    {
        id: 'endpoints',
        prompt_template: 'Which API endpoints should the backend expose?',
        answer_type: 'multi_select',
        required: true,
        gain: 0.85,
        dynamicOptions: (a) => endpointsFromClientCalls(a).map((p) => opt(p)),
        // Default = exactly the endpoints the frontend already calls.
        prefill: (a) => {
            const eps = endpointsFromClientCalls(a);
            return { value: eps, confidence: eps.length > 0 ? 0.8 : 0.3 };
        },
    },
    {
        id: 'data_entities',
        prompt_template: 'What should the backend store? (one entity per item, e.g. products, orders)',
        answer_type: 'multi_select',
        required: true,
        gain: 0.9,
        dynamicOptions: (a) => entitiesFromAnalysis(a).map((n) => opt(n, titleCase(n))),
        // The resource segments of the frontend's own calls are a decent guess, but
        // rarely a complete schema — low enough confidence that we ask.
        prefill: (a) => {
            const entities = entitiesFromAnalysis(a);
            return { value: entities, confidence: entities.length > 0 ? 0.5 : 0.15 };
        },
    },
    {
        id: 'auth',
        prompt_template: 'Does the API need user accounts (sign up / sign in)?',
        answer_type: 'boolean',
        required: true,
        gain: 0.8,
        // Infer yes when the frontend calls an auth/login endpoint.
        prefill: (a) => {
            const hasAuthCall = a.present.client_calls.some((c) => /\/(auth|login|signin|session)/i.test(c.path));
            return hasAuthCall ? { value: true, confidence: 0.7 } : { value: false, confidence: 0.5 };
        },
    },
    {
        id: 'integrations',
        prompt_template: 'Any server-side integrations the API needs?',
        answer_type: 'multi_select',
        required: false,
        // Optional, but high-gain: uploads/email/payments/push each add real routes
        // and dependencies to the generated server, so it clears HIGH_GAIN_THRESHOLD
        // and gets asked when there is budget left.
        gain: 0.7,
        staticOptions: INTEGRATION_OPTIONS,
        prefill: () => ({ value: [], confidence: 0.6 }),
    },
];

// ── Gap: "missing mobile app over existing backend" (mobile_app) ──────────────
export const MOBILE_APP_SLOTS: SlotDefinition[] = [
    {
        id: 'mobile_framework',
        prompt_template: 'Which mobile framework should I build the app with?',
        answer_type: 'single_select',
        required: true,
        gain: 0.9,
        // Dax generates Expo SDK 54 / React Native — recommend Expo.
        staticOptions: [opt('expo', 'Expo (React Native)'), opt('react_native', 'React Native (bare)')],
        prefill: () => ({ value: 'expo', confidence: 0.7 }),
    },
    {
        id: 'screens',
        prompt_template: 'Which screens should the mobile app include?',
        answer_type: 'multi_select',
        required: true,
        gain: 0.85,
        // Same "resources → screens" inference as the web frontend.
        dynamicOptions: (a) => screensFromAnalysis(a).map((n) => opt(n, titleCase(n))),
        prefill: (a) => {
            const screens = screensFromAnalysis(a);
            return { value: screens, confidence: screens.length > 0 ? 0.8 : 0.3 };
        },
    },
    {
        id: 'auth_ui',
        prompt_template: 'Build login + protected screens wired to the existing auth?',
        answer_type: 'boolean',
        required: true,
        gain: 0.8,
        prefill: (a) =>
            a.present.auth !== null
                ? { value: true, confidence: 0.85 }
                : { value: false, confidence: 0.5 },
    },
    {
        id: 'navigation',
        prompt_template: 'Which navigation pattern?',
        answer_type: 'single_select',
        required: false,
        gain: 0.5,
        staticOptions: [opt('tabs', 'Bottom tabs'), opt('stack', 'Stack'), opt('drawer', 'Drawer')],
        prefill: () => ({ value: 'tabs', confidence: 0.6 }),
    },
    {
        id: 'push_notifications',
        prompt_template: 'Include push notifications?',
        answer_type: 'boolean',
        required: false,
        gain: 0.3,
        prefill: () => ({ value: false, confidence: 0.6 }),
    },
];

// ── Gap: "missing backend behind an existing mobile app" (mobile_backend) ─────
// Partial Gen 2.0 pairing C. Under D1 the stack is FIXED (Fastify + Drizzle +
// Neon in a `server/` workspace), so — unlike the older catalogs — there is no
// language/framework/database question here: every slot is about the PRODUCT
// (what to persist, who signs in, which existing screens get wired, what the app
// does offline), which is what actually changes the generated code.
export const MOBILE_BACKEND_SLOTS: SlotDefinition[] = [
    {
        id: 'data_entities',
        prompt_template: 'What should the backend store? (one entity per item, e.g. notes, tasks, users)',
        answer_type: 'multi_select',
        required: true,
        gain: 0.95,
        // An app with local-only state exposes no routes/tables, so the best
        // available signal is its feature/module names — often empty, hence the
        // low confidence that makes the planner ASK.
        dynamicOptions: (a) => entitiesFromAnalysis(a).map((n) => opt(n, titleCase(n))),
        prefill: (a) => {
            const entities = entitiesFromAnalysis(a);
            return { value: entities, confidence: entities.length > 0 ? 0.5 : 0.15 };
        },
    },
    {
        id: 'auth',
        prompt_template: 'Do users need accounts (sign up / sign in) so their data is per-user?',
        answer_type: 'boolean',
        required: true,
        gain: 0.85,
        // The app already having an auth scheme is strong evidence it wants real
        // accounts on the server side too.
        prefill: (a) =>
            a.present.auth !== null
                ? { value: true, confidence: 0.8 }
                : { value: false, confidence: 0.4 },
    },
    {
        id: 'screens_to_wire',
        prompt_template: 'Which existing screens should switch from local state to the backend?',
        answer_type: 'multi_select',
        required: true,
        gain: 0.8,
        dynamicOptions: (a) => screensFromAnalysis(a).map((n) => opt(n, titleCase(n))),
        // Default = every screen we can see; D4 means the PR rewires them, so an
        // empty/low-confidence inference must surface as a question.
        prefill: (a) => {
            const screens = screensFromAnalysis(a);
            return { value: screens, confidence: screens.length > 0 ? 0.5 : 0.15 };
        },
    },
    {
        id: 'offline_behaviour',
        prompt_template: 'What should the app do with no network?',
        answer_type: 'single_select',
        required: false,
        gain: 0.5,
        staticOptions: [
            opt('online_only', 'Require a connection'),
            opt('cache_reads', 'Show the last-loaded data'),
        ],
        prefill: () => ({ value: 'cache_reads', confidence: 0.6 }),
    },
    {
        id: 'integrations',
        prompt_template: 'Any server-side integrations the API needs?',
        answer_type: 'multi_select',
        required: false,
        // Optional, but high-gain: uploads/email/payments/push each add real routes
        // and dependencies to the generated server, so it clears HIGH_GAIN_THRESHOLD
        // and gets asked when there is budget left.
        gain: 0.7,
        staticOptions: INTEGRATION_OPTIONS,
        prefill: () => ({ value: [], confidence: 0.6 }),
    },
];

// ── Gap: "missing admin panel over an existing app" (admin_panel) — B-M4-02 ────
export const ADMIN_PANEL_SLOTS: SlotDefinition[] = [
    {
        id: 'resources',
        prompt_template: 'Which resources should the admin panel manage?',
        answer_type: 'multi_select',
        required: true,
        gain: 0.9,
        // The manageable resources = the app's detected models/resources.
        dynamicOptions: (a) => screensFromAnalysis(a).map((n) => opt(n, titleCase(n))),
        prefill: (a) => {
            const r = screensFromAnalysis(a);
            return { value: r, confidence: r.length > 0 ? 0.8 : 0.3 };
        },
    },
    {
        id: 'actions',
        prompt_template: 'Which actions should each resource support?',
        answer_type: 'multi_select',
        required: true,
        gain: 0.7,
        staticOptions: [opt('list', 'List'), opt('create', 'Create'), opt('edit', 'Edit'), opt('delete', 'Delete')],
        // Full CRUD by default.
        prefill: () => ({ value: ['list', 'create', 'edit', 'delete'], confidence: 0.7 }),
    },
    {
        id: 'role_model',
        prompt_template: 'Who can access the admin panel?',
        answer_type: 'single_select',
        required: true,
        gain: 0.7,
        staticOptions: [
            opt('admin_only', 'Admin role only'),
            opt('roles', 'Role-based'),
            opt('any_authenticated', 'Any signed-in user'),
        ],
        // Gate behind the existing auth; default to an admin-only role.
        prefill: (a) => ({ value: 'admin_only', confidence: a.present.auth !== null ? 0.6 : 0.4 }),
    },
];

// ── Gap: "a named module/feature added to an existing app" (module) — B-M4-02 ──
export const MODULE_SLOTS: SlotDefinition[] = [
    {
        id: 'module_surface',
        prompt_template: 'Is the module frontend, backend, or both?',
        answer_type: 'single_select',
        required: true,
        gain: 0.8,
        staticOptions: [opt('frontend', 'Frontend'), opt('backend', 'Backend'), opt('fullstack', 'Both')],
        prefill: () => ({ value: 'fullstack', confidence: 0.4 }),
    },
    {
        id: 'integration_seam',
        prompt_template: 'Where should the module plug into the existing app?',
        answer_type: 'text',
        required: true,
        gain: 0.7,
        // The seam is repo-specific — the user (or the module spec) supplies it.
        prefill: () => ({ value: null, confidence: 0.2 }),
    },
];

/** The slot catalog for a gap type. */
export function slotsForGap(kind: PartialScope): SlotDefinition[] {
    switch (kind) {
        case 'web_frontend':
            return WEB_FRONTEND_SLOTS;
        case 'web_backend':
            return WEB_BACKEND_SLOTS;
        case 'mobile_app':
            return MOBILE_APP_SLOTS;
        case 'mobile_backend':
            return MOBILE_BACKEND_SLOTS;
        case 'admin_panel':
            return ADMIN_PANEL_SLOTS;
        case 'module':
            return MODULE_SLOTS;
    }
}
