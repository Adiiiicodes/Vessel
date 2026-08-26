// Planner tests — the decision core is pure, so this is the highest-value suite.
// Covers selection/ranking determinism, the budget cap (over-asking guard),
// required-not-silently-defaulted (under-asking guard), skip→assumption,
// early-exit, and isolated phrasing (injected mock + LLM-phraser fallback).

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    selectSlots,
    planQuestions,
    assembleSpec,
    createLlmPhraser,
    templatePhraser,
    DEFAULT_QUESTION_BUDGET,
    type QuestionPhraser,
    type PhraseContext,
} from './planner.js';
import type {
    AnalysisResult,
    Answer,
    GapTarget,
    PartialScope,
    Slot,
} from '../types/partial-gen.types.js';

const backendAnalysis: AnalysisResult = {
    stack: {
        languages: ['python'],
        frameworks: ['fastapi'],
        package_manager: 'pip',
        database: 'postgresql',
        styling: null,
        deploy_target: null,
        confidence: 0.9,
    },
    project_type: 'backend',
    workspaces: [{ path: '.', kind: 'backend', framework: 'fastapi' }],
    present: {
        routes: [
            { method: 'GET', path: '/health', handler_ref: 'app/main.py' },
            { method: 'GET', path: '/users', handler_ref: 'app/main.py' },
            { method: 'POST', path: '/auth/login', handler_ref: 'app/auth.py' },
        ],
        client_calls: [],
        db_schema: [
            { table: 'users', columns: ['id', 'email'] },
            { table: 'orders', columns: ['id', 'user_id'] },
        ],
        auth: { scheme: 'jwt', ref: 'app/auth.py' },
        modules: ['auth', 'users'],
    },
    missing: [{ kind: 'web_frontend', summary: 'No frontend', confidence: 0.9, rationale: 'no next.config' }],
    runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
};

const frontendAnalysis: AnalysisResult = {
    stack: {
        languages: ['typescript'],
        frameworks: ['nextjs', 'react'],
        package_manager: 'pnpm',
        database: null,
        styling: 'tailwind',
        deploy_target: null,
        confidence: 0.9,
    },
    project_type: 'frontend',
    workspaces: [{ path: '.', kind: 'frontend', framework: 'nextjs' }],
    present: {
        routes: [],
        client_calls: [
            { method: 'GET', path: '/api/products', source_ref: 'app/page.tsx' },
            { method: 'GET', path: 'https://api.example.com/orders', source_ref: 'app/page.tsx' },
        ],
        db_schema: [],
        auth: null,
        modules: [],
    },
    missing: [{ kind: 'web_backend', summary: 'No backend', confidence: 0.85, rationale: 'no api routes' }],
    runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
};

// A local-state-only Expo app — the pairing-C source repo.
const mobileAnalysis: AnalysisResult = {
    stack: {
        languages: ['typescript'],
        frameworks: ['expo', 'react'],
        package_manager: 'npm',
        database: null,
        styling: null,
        deploy_target: null,
        confidence: 0.85,
    },
    project_type: 'mobile',
    workspaces: [{ path: '.', kind: 'mobile', framework: 'expo' }],
    present: { routes: [], client_calls: [], db_schema: [], auth: null, modules: ['notes', 'tags'] },
    missing: [{ kind: 'mobile_backend', summary: 'No backend', confidence: 0.9, rationale: 'local state only' }],
    runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
};

const backendGap: GapTarget = { kind: 'web_backend', summary: 'Build the API', module_spec: null };
const ids = (slots: Slot[]): string[] => slots.map((s) => s.id);

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('selectSlots — pure selection core', () => {
    it('defaults the gap to the top detected missing item', () => {
        // No gap passed → derives web_frontend from backendAnalysis.missing[0].
        const sel = selectSlots(backendAnalysis, null, []);
        expect(sel.gap.kind).toBe('web_frontend');
        expect(sel.allSlots.map((s) => s.id)).toContain('frontend_framework');
    });

    it('web_frontend over a well-detected backend asks only the framework (no over-asking)', () => {
        // screens/auth_ui are high-confidence (auto-accepted); styling/design optional + confident.
        const sel = selectSlots(backendAnalysis, null, [], { gap: { kind: 'web_frontend', summary: '', module_spec: null } });
        expect(ids(sel.selected)).toEqual(['frontend_framework']);
    });

    it('web_backend selects the low-confidence required + high-gain slots, ranked by gain×(1−conf)', () => {
        const sel = selectSlots(frontendAnalysis, null, [], { gap: backendGap });
        // data_entities 0.45 > auth 0.40 > integrations 0.28; endpoints is
        // high-confidence (0.8) → skipped. Under D1 there is no
        // language/framework/database question to rank at all.
        expect(ids(sel.selected)).toEqual(['data_entities', 'auth', 'integrations']);
    });

    it('D1: the interview never asks the user to choose a backend stack', () => {
        const sel = selectSlots(frontendAnalysis, null, [], { gap: backendGap });
        const all = ids(sel.allSlots);
        for (const dead of ['backend_language', 'backend_framework', 'database']) {
            expect(all).not.toContain(dead);
        }
    });

    it('is deterministic — identical inputs yield identical selection + order', () => {
        const a = selectSlots(frontendAnalysis, null, [], { gap: backendGap });
        const b = selectSlots(frontendAnalysis, null, [], { gap: backendGap });
        expect(ids(a.selected)).toEqual(ids(b.selected));
    });

    it('folds understanding overrides over the analysis before pre-fill', async () => {
        // A corrected framework must reach the PHRASING too — defaultWhy grounds the
        // data_entities question in the detected stack.
        const qs = await planQuestions(frontendAnalysis, { stack: { frameworks: ['remix'] } }, [], {
            gap: backendGap,
        });
        const entities = qs.find((q) => q.slot_id === 'data_entities');
        expect(entities?.why).toMatch(/remix/i);
    });
});

describe('budget — over-asking vs under-asking', () => {
    it('trims optional slots to the budget (over-asking guard)', () => {
        const sel = selectSlots(frontendAnalysis, null, [], { gap: backendGap, budget: 2 });
        expect(sel.selected).toHaveLength(2);
        expect(ids(sel.selected)).not.toContain('integrations'); // the optional slot is dropped
    });

    it('never drops a required slot below budget (under-asking guard)', () => {
        const sel = selectSlots(frontendAnalysis, null, [], { gap: backendGap, budget: 1 });
        // Both required low-confidence slots are asked despite budget=1.
        expect(ids(sel.selected).sort()).toEqual(['auth', 'data_entities']);
    });

    it('uses the default budget when none is given', () => {
        const sel = selectSlots(frontendAnalysis, null, [], { gap: backendGap });
        expect(sel.selected.length).toBeLessThanOrEqual(DEFAULT_QUESTION_BUDGET);
        expect(sel.selected).toHaveLength(3);
    });
});

describe('early-exit & multi-round', () => {
    it('drops already-answered slots and early-exits when nothing askable remains', async () => {
        const round1 = await planQuestions(frontendAnalysis, null, [], { gap: backendGap });
        expect(round1.map((q) => q.slot_id)).toEqual(['data_entities', 'auth', 'integrations']);

        // Answer everything asked → next round has only the high-confidence `endpoints` left, which
        // is auto-accepted, so the planner early-exits (→ straight to the confirm gate).
        const answers: Answer[] = round1.map((q) => ({ slot_id: q.slot_id, value: 'products', skipped: false }));
        const round2 = await planQuestions(frontendAnalysis, null, answers, { gap: backendGap });
        expect(round2).toEqual([]);
    });
});

describe('phrasing is isolated behind an injectable phraser', () => {
    it('planQuestions uses the injected phraser and passes it exactly the selected slots', async () => {
        const seen: string[] = [];
        const mock: QuestionPhraser = {
            phrase(slots: Slot[], _ctx: PhraseContext): Promise<Map<string, { question: string; why: string }>> {
                seen.push(...slots.map((s) => s.id));
                return Promise.resolve(new Map(slots.map((s) => [s.id, { question: `Q:${s.id}`, why: `why:${s.id}` }])));
            },
        };
        const qs = await planQuestions(frontendAnalysis, null, [], { gap: backendGap, phraser: mock });
        expect(seen).toEqual(['data_entities', 'auth', 'integrations']);
        expect(qs.find((q) => q.slot_id === 'data_entities')?.question).toBe('Q:data_entities');
    });

    it('falls back to the slot template when the phraser omits a slot', async () => {
        const partial: QuestionPhraser = {
            phrase(): Promise<Map<string, { question: string; why: string }>> {
                return Promise.resolve(new Map<string, { question: string; why: string }>()); // omits everything
            },
        };
        const qs = await planQuestions(frontendAnalysis, null, [], { gap: backendGap, phraser: partial });
        const entities = qs.find((q) => q.slot_id === 'data_entities');
        expect(entities?.question).toMatch(/^What should the backend store\?/); // the slot prompt_template
        expect(entities?.why.length).toBeGreaterThan(0);
    });

    it('maps slot metadata onto the Question (options, default, required, group_id)', async () => {
        const qs = await planQuestions(frontendAnalysis, null, [], { gap: backendGap });
        const entities = qs.find((q) => q.slot_id === 'data_entities');
        expect(entities?.required).toBe(true);
        expect(entities?.inferred_default).toEqual(expect.arrayContaining(['products']));
        expect(entities?.options?.some((o) => o.value === 'products')).toBe(true);
        // data_entities + auth are coupled (shape of the data) → share a group_id.
        expect(entities?.group_id).toBe('backend_shape');
        expect(qs.find((q) => q.slot_id === 'auth')?.group_id).toBe('backend_shape');
        expect(qs.find((q) => q.slot_id === 'integrations')?.group_id).toBeNull();
    });

    it('createLlmPhraser falls back to template phrasing when the LLM call fails', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
        const phraser = createLlmPhraser({ apiKey: 'k', model: 'm', appUrl: 'http://x', timeoutMs: 1000 });
        const { selected } = selectSlots(frontendAnalysis, null, [], { gap: backendGap });
        const map = await phraser.phrase(selected, { analysis: frontendAnalysis, gap: backendGap });
        // Falls back to the deterministic template (question === prompt_template).
        expect(map.get('data_entities')?.question).toMatch(/^What should the backend store\?/);
    });

    it('createLlmPhraser makes no call for an empty slot list', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const phraser = createLlmPhraser({ apiKey: 'k', model: 'm', appUrl: 'http://x', timeoutMs: 1000 });
        const map = await phraser.phrase([], { analysis: frontendAnalysis, gap: backendGap });
        expect(map.size).toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('templatePhraser grounds the "why" in detected facts', async () => {
        const { selected } = selectSlots(backendAnalysis, null, [], { gap: { kind: 'web_frontend', summary: '', module_spec: null } });
        const map = await templatePhraser.phrase(selected, { analysis: backendAnalysis, gap: { kind: 'web_frontend', summary: '', module_spec: null } });
        expect(map.get('frontend_framework')?.why).toContain('fastapi');
    });

    // BUG B — the LLM phrasing prompt used to omit gap.module_spec entirely, so
    // the interview never referenced the user's own free-text ask even when it
    // was populated. Assert the OpenRouter request body actually quotes it.
    it('createLlmPhraser quotes a non-null module_spec in the LLM user prompt (BUG B)', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ choices: [{ message: { content: '[]' } }] }),
        });
        vi.stubGlobal('fetch', fetchMock);
        const phraser = createLlmPhraser({ apiKey: 'k', model: 'm', appUrl: 'http://x', timeoutMs: 1000 });
        const { selected } = selectSlots(frontendAnalysis, null, [], { gap: backendGap });
        const gapWithAsk: GapTarget = {
            kind: 'web_frontend',
            summary: 'Build a frontend',
            module_spec: 'Just add a simple About page',
        };
        await phraser.phrase(selected, { analysis: frontendAnalysis, gap: gapWithAsk });

        expect(fetchMock).toHaveBeenCalled();
        const calls = fetchMock.mock.calls as unknown[][];
        const requestInit = calls[0]?.[1] as RequestInit;
        const body = JSON.parse(requestInit.body as string) as {
            messages: { role: string; content: string }[];
        };
        const userMessage = body.messages.find((m) => m.role === 'user')?.content ?? '';
        expect(userMessage).toContain('The user specifically asked for: "Just add a simple About page"');
    });

    it('createLlmPhraser adds no module_spec note when the gap has none', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ choices: [{ message: { content: '[]' } }] }),
        });
        vi.stubGlobal('fetch', fetchMock);
        const phraser = createLlmPhraser({ apiKey: 'k', model: 'm', appUrl: 'http://x', timeoutMs: 1000 });
        const { selected } = selectSlots(frontendAnalysis, null, [], { gap: backendGap });
        await phraser.phrase(selected, { analysis: frontendAnalysis, gap: backendGap });

        const calls = fetchMock.mock.calls as unknown[][];
        const requestInit = calls[0]?.[1] as RequestInit;
        const body = JSON.parse(requestInit.body as string) as {
            messages: { role: string; content: string }[];
        };
        const userMessage = body.messages.find((m) => m.role === 'user')?.content ?? '';
        expect(userMessage).not.toContain('specifically asked for');
    });
});

describe('assembleSpec — confirm-gate freeze', () => {
    it('resolves explicit answers, defaults the rest, and never silently defaults (all surfaced)', () => {
        const spec = assembleSpec({ analysis: frontendAnalysis, overrides: null, gap: backendGap, answers: [] });
        // Every catalog slot resolved...
        expect(Object.keys(spec.resolved_slots).sort()).toEqual(
            ['auth', 'data_entities', 'endpoints', 'integrations'].sort(),
        );
        // ...and every default-derived value surfaced as an assumption (nothing silent).
        expect(spec.summary.assumptions).toHaveLength(4);
        expect(spec.partial_scope).toBe('web_backend');
    });

    it('explicit answer wins; a skip becomes a flagged assumption', () => {
        const answers: Answer[] = [
            { slot_id: 'data_entities', value: ['invoices'], skipped: false },
            { slot_id: 'auth', value: null, skipped: true },
        ];
        const spec = assembleSpec({ analysis: frontendAnalysis, overrides: null, gap: backendGap, answers });
        expect(spec.resolved_slots['data_entities']).toEqual(['invoices']); // explicit answer
        expect(spec.resolved_slots['auth']).toBe(false); // skip → inferred default
        // entities answered explicitly → no assumption; auth skipped → flagged.
        expect(spec.summary.assumptions.some((a) => /skipped.*auth/i.test(a))).toBe(true);
        expect(spec.summary.assumptions.some((a) => /data entities/i.test(a))).toBe(false);
        expect(spec.summary.assumptions.some((a) => /detected default.*endpoints/i.test(a))).toBe(true);
    });

    it('builds a plain-language summary of what will be built and modified', () => {
        const answers: Answer[] = [
            { slot_id: 'data_entities', value: ['products', 'orders'], skipped: false },
            { slot_id: 'auth', value: true, skipped: false },
        ];
        const spec = assembleSpec({ analysis: frontendAnalysis, overrides: null, gap: backendGap, answers, estimatedCredits: 42 });
        // D1 — the stack is stated as a fact; the user was never asked to pick it.
        expect(spec.summary.will_build[0]).toMatch(/Fastify.*Drizzle.*Postgres/i);
        expect(spec.summary.will_build.some((l) => /Endpoints:.*\/api\/products/.test(l))).toBe(true);
        expect(spec.summary.will_build.some((l) => /Tables:.*products.*orders/.test(l))).toBe(true);
        expect(spec.summary.will_build.some((l) => /accounts/i.test(l))).toBe(true);
        expect(spec.summary.will_modify.join(' ')).toMatch(/endpoints your frontend already calls/i);
        // D4 — the PR rewires the existing frontend, not just adds the backend.
        expect(spec.summary.will_modify.join(' ')).toMatch(/Rewire your existing pages/i);
        expect(spec.summary.estimated_credits).toBe(42);
    });

    it('frontend gap summary integrates with detected routes + auth (no backend changes)', () => {
        const spec = assembleSpec({
            analysis: backendAnalysis,
            overrides: null,
            gap: { kind: 'web_frontend', summary: '', module_spec: null },
            answers: [{ slot_id: 'frontend_framework', value: 'nextjs', skipped: false }],
        });
        expect(spec.summary.will_build[0]).toMatch(/nextjs frontend/i);
        expect(spec.summary.will_modify.join(' ')).toMatch(/jwt auth/i);
    });

    it('mobile_app gap summary: expo app wired to the existing backend (B-M3-06)', () => {
        const spec = assembleSpec({
            analysis: backendAnalysis,
            overrides: null,
            gap: { kind: 'mobile_app', summary: '', module_spec: null },
            answers: [{ slot_id: 'mobile_framework', value: 'expo', skipped: false }],
        });
        expect(spec.partial_scope).toBe('mobile_app');
        expect(spec.summary.will_build[0]).toMatch(/expo mobile app/i);
        expect(spec.summary.will_build.some((l) => /Login and protected screens/.test(l))).toBe(true);
        expect(spec.summary.will_modify.join(' ')).toMatch(/Wire the mobile app to your.*API routes.*no backend changes/i);
    });

    it('mobile_backend gap summary: names the D1 stack + the tables, never a generic fallback', () => {
        const spec = assembleSpec({
            analysis: mobileAnalysis,
            overrides: null,
            gap: { kind: 'mobile_backend', summary: 'Build the API', module_spec: null },
            answers: [
                { slot_id: 'data_entities', value: ['notes', 'tags'], skipped: false },
                { slot_id: 'auth', value: true, skipped: false },
            ],
        });
        expect(spec.partial_scope).toBe('mobile_backend');
        // The gap-specific branch ran — NOT the `gap.summary` fallback line, which
        // is how a missing branch fails (silently, with no compile error).
        expect(spec.summary.will_build).not.toContain('Build the API');
        expect(spec.summary.will_build[0]).toMatch(/Fastify.*Drizzle.*Postgres/i);
        expect(spec.summary.will_build.some((l) => /Tables:.*notes.*tags/.test(l))).toBe(true);
        expect(spec.summary.will_build.some((l) => /accounts/i.test(l))).toBe(true);
        expect(spec.summary.will_build.some((l) => /Offline: cache_reads/.test(l))).toBe(true);
        // D4 — the PR rewires the existing app, so will_modify is NOT "nothing".
        const modify = spec.summary.will_modify.join(' ');
        expect(modify).toMatch(/server\/.*workspace/i);
        expect(modify).toMatch(/local state to real API calls/i);
        expect(modify).toMatch(/base URL/i);
        expect(spec.summary.will_modify).not.toContain('No existing code is modified.');
    });

    // Guard against the failure mode the plan digest flagged: buildWillBuild /
    // buildWillModify used to be if/else chains with a generic fallback, so a new
    // PartialScope shipped a useless summary with NO compile error. Both are now
    // exhaustive switches; this asserts every scope produces real, distinct text.
    it('every PartialScope produces a scope-specific summary (no silent fallback)', () => {
        const scopes: PartialScope[] = [
            'web_frontend',
            'web_backend',
            'mobile_app',
            'mobile_backend',
            'admin_panel',
            'module',
        ];
        const sentinel = 'SENTINEL-GAP-SUMMARY';
        // Per-scope proof that the RIGHT branch ran, not just a non-empty one.
        const expected: Record<PartialScope, RegExp> = {
            web_frontend: /frontend/i,
            web_backend: /backend|api/i,
            mobile_app: /mobile app/i,
            mobile_backend: /server\/|fastify/i,
            admin_panel: /admin panel/i,
            module: /module/i,
        };
        for (const kind of scopes) {
            const spec = assembleSpec({
                analysis: kind === 'mobile_backend' ? mobileAnalysis : backendAnalysis,
                overrides: null,
                gap: { kind, summary: sentinel, module_spec: kind === 'module' ? 'payments' : null },
                answers: [],
            });
            expect(spec.partial_scope).toBe(kind);
            expect(spec.summary.will_build.length).toBeGreaterThan(0);
            // The generic `gap.summary` fallback line must never appear.
            expect(spec.summary.will_build).not.toContain(sentinel);
            expect(spec.summary.will_build[0]).toMatch(expected[kind]);
            expect(spec.summary.will_modify.length).toBeGreaterThan(0);
        }
    });

    it('admin_panel gap summary: CRUD at /admin reusing the existing auth (B-M4-02)', () => {
        const spec = assembleSpec({
            analysis: backendAnalysis,
            overrides: null,
            gap: { kind: 'admin_panel', summary: '', module_spec: null },
            answers: [],
        });
        expect(spec.partial_scope).toBe('admin_panel');
        expect(spec.summary.will_build[0]).toMatch(/admin panel mounted at \/admin/i);
        expect(spec.summary.will_build.some((l) => /Manages:.*users/.test(l))).toBe(true);
        expect(spec.summary.will_modify.join(' ')).toMatch(/Reuse your jwt auth and mount under \/admin/i);
    });

    // Train #27 — an admin_panel gap is wired into the app's OWN database, not
    // the D1 Postgres/Drizzle generated-backend stack, so a non-Postgres app
    // must get an honest, explicit heads-up BEFORE the user spends credits.
    it('admin_panel on a non-Postgres backend surfaces an honest assumption note', () => {
        const spec = assembleSpec({
            analysis: { ...backendAnalysis, stack: { ...backendAnalysis.stack, database: 'mongodb' } },
            overrides: null,
            gap: { kind: 'admin_panel', summary: '', module_spec: null },
            answers: [],
        });
        expect(spec.summary.assumptions.some((a) => /mongodb, not postgres/i.test(a))).toBe(true);
    });

    it('admin_panel with no detected database surfaces a different honest note', () => {
        const spec = assembleSpec({
            analysis: { ...backendAnalysis, stack: { ...backendAnalysis.stack, database: null } },
            overrides: null,
            gap: { kind: 'admin_panel', summary: '', module_spec: null },
            answers: [],
        });
        expect(spec.summary.assumptions.some((a) => /no existing database was detected/i.test(a))).toBe(true);
    });

    it('admin_panel on a Postgres backend adds no extra assumption', () => {
        const spec = assembleSpec({
            analysis: backendAnalysis, // database: 'postgresql'
            overrides: null,
            gap: { kind: 'admin_panel', summary: '', module_spec: null },
            answers: [],
        });
        expect(spec.summary.assumptions.some((a) => /postgres/i.test(a))).toBe(false);
    });

    it('a non-admin_panel gap never gets the database assumption note', () => {
        const spec = assembleSpec({
            analysis: { ...backendAnalysis, stack: { ...backendAnalysis.stack, database: 'mongodb' } },
            overrides: null,
            gap: { kind: 'web_backend', summary: '', module_spec: null },
            answers: [],
        });
        expect(spec.summary.assumptions.some((a) => /mongodb/i.test(a))).toBe(false);
    });

    it('module gap summary: names the module + integrates at the seam (B-M4-02)', () => {
        const spec = assembleSpec({
            analysis: backendAnalysis,
            overrides: null,
            gap: { kind: 'module', summary: '', module_spec: 'payments: stripe checkout' },
            answers: [{ slot_id: 'module_surface', value: 'fullstack', skipped: false }],
        });
        expect(spec.partial_scope).toBe('module');
        expect(spec.summary.will_build[0]).toMatch(/payments: stripe checkout/);
        expect(spec.summary.will_modify.join(' ')).toMatch(/Integrate the module at the named seam/i);
    });

    // BUG B — gap.module_spec (the user's own free-text ask) used to be folded
    // into will_build only for kind==='module'; every other kind silently
    // dropped it from the confirm-gate summary even when non-null (e.g. a user
    // types "just add a simple About page" alongside a `web_frontend` card).
    it('surfaces a non-null module_spec in the confirm-gate summary even for a non-module gap (BUG B)', () => {
        const spec = assembleSpec({
            analysis: backendAnalysis,
            overrides: null,
            gap: { kind: 'web_frontend', summary: 'Build a frontend', module_spec: 'Just add a simple About page' },
            answers: [],
        });
        expect(spec.partial_scope).toBe('web_frontend');
        expect(spec.summary.will_build[0]).toMatch(/Per your request: Just add a simple About page/);
    });

    it('does not duplicate module_spec for a module gap (already folded into its own line)', () => {
        const spec = assembleSpec({
            analysis: backendAnalysis,
            overrides: null,
            gap: { kind: 'module', summary: '', module_spec: 'payments: stripe checkout' },
            answers: [],
        });
        expect(spec.summary.will_build.filter((l) => l.includes('payments: stripe checkout')).length).toBe(1);
    });
});
