// PartialGenService.submitUnderstanding — orchestration unit tests with a fake
// repository (no DB, no LLM). The planner's question generation is exercised
// through its deterministic template phrasing (no phraser injected).

import { describe, it, expect } from 'vitest';
import AdmZip from 'adm-zip';
import { PartialGenService, type PartialGenServiceDeps } from './partial-gen.service.js';
import { type PartialGenRepository, allowedFromStates } from './partial-gen.repository.js';
import { GitHubSecretScanError } from '../github/utils/github-errors.js';
import type {
    AnalysisResult,
    Answer,
    ConfirmedSpec,
    Delivery,
    GapTarget,
    PartialGenSessionRow,
    PartialGenStatus,
} from './types/partial-gen.types.js';
import type { ConversionSpec } from '../conversion/index.js';

const USER = 'user-1';
const SID = 'sess-1';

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
        routes: [{ method: 'GET', path: '/users', handler_ref: 'app/main.py' }],
        client_calls: [],
        db_schema: [{ table: 'users', columns: ['id'] }],
        auth: { scheme: 'jwt', ref: 'app/auth.py' },
        modules: ['users'],
    },
    missing: [{ kind: 'web_frontend', summary: 'No frontend', confidence: 0.9, rationale: 'no ui' }],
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
        client_calls: [{ method: 'GET', path: '/api/products', source_ref: 'app/page.tsx' }],
        db_schema: [],
        auth: null,
        modules: [],
    },
    missing: [{ kind: 'web_backend', summary: 'No backend', confidence: 0.85, rationale: 'no api' }],
    runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
};

const frontendGap: GapTarget = { kind: 'web_frontend', summary: 'Build the UI', module_spec: null };
const backendGap: GapTarget = { kind: 'web_backend', summary: 'Build the API', module_spec: null };

function makeRow(overrides: Partial<PartialGenSessionRow>): PartialGenSessionRow {
    return {
        id: SID,
        user_id: USER,
        project_id: 'proj-1',
        mode: 'extend',
        source_repo_full_name: 'octo/app',
        source_branch: 'main',
        base_commit_sha: 'abc123',
        user_prompt: null,
        conversion_spec: null,
        status: 'analyzed',
        analysis_result: backendAnalysis,
        understanding_overrides: null,
        gap_target: null,
        questions: null,
        answers: null,
        confirmed_spec: null,
        delivery: null,
        error: null,
        generation_id: 'gen-1',
        converged_spec_summary: null,
        created_at: new Date(0),
        updated_at: new Date(0),
        ...overrides,
    };
}

/** Minimal stateful fake faithfully enforcing the real transition guard. */
class FakeRepo {
    public row: PartialGenSessionRow;
    public sets: Record<string, unknown> = {};

    constructor(row: PartialGenSessionRow) {
        this.row = row;
    }
    getByIdForUser(id: string, userId: string): Promise<PartialGenSessionRow | null> {
        return Promise.resolve(id === this.row.id && userId === this.row.user_id ? this.row : null);
    }
    updateStatus(id: string, userId: string, to: PartialGenStatus): Promise<PartialGenSessionRow | null> {
        if (id !== this.row.id || userId !== this.row.user_id) return Promise.resolve(null);
        if (!allowedFromStates(to).includes(this.row.status)) return Promise.resolve(null);
        this.row = { ...this.row, status: to };
        return Promise.resolve(this.row);
    }
    setUnderstandingOverrides(_id: string, _u: string, v: unknown): Promise<void> {
        this.sets['understanding_overrides'] = v;
        this.row = { ...this.row, understanding_overrides: v as PartialGenSessionRow['understanding_overrides'] };
        return Promise.resolve();
    }
    setGapTarget(_id: string, _u: string, v: unknown): Promise<void> {
        this.sets['gap_target'] = v;
        this.row = { ...this.row, gap_target: v as PartialGenSessionRow['gap_target'] };
        return Promise.resolve();
    }
    setQuestions(_id: string, _u: string, v: unknown): Promise<void> {
        this.sets['questions'] = v;
        this.row = { ...this.row, questions: v as PartialGenSessionRow['questions'] };
        return Promise.resolve();
    }
    setConvergedSummary(_id: string, _u: string, v: unknown): Promise<void> {
        this.sets['converged_spec_summary'] = v;
        this.row = { ...this.row, converged_spec_summary: v as PartialGenSessionRow['converged_spec_summary'] };
        return Promise.resolve();
    }
    setAnswers(_id: string, _u: string, v: unknown): Promise<void> {
        this.sets['answers'] = v;
        this.row = { ...this.row, answers: v as PartialGenSessionRow['answers'] };
        return Promise.resolve();
    }
    /** Toggle to simulate a concurrent status change racing the atomic freeze. */
    public freezeShouldFail = false;
    freezeConfirmedSpec(
        _id: string,
        _u: string,
        v: unknown,
        fromStates: PartialGenStatus[],
    ): Promise<PartialGenSessionRow | null> {
        if (this.freezeShouldFail || !fromStates.includes(this.row.status)) return Promise.resolve(null);
        this.sets['confirmed_spec'] = v;
        this.row = { ...this.row, confirmed_spec: v as PartialGenSessionRow['confirmed_spec'], status: 'scope_confirmed' };
        return Promise.resolve(this.row);
    }
    setDelivery(_id: string, _u: string, v: unknown): Promise<void> {
        this.sets['delivery'] = v;
        this.row = { ...this.row, delivery: v as PartialGenSessionRow['delivery'] };
        return Promise.resolve();
    }
    setError(_id: string, _u: string, v: unknown): Promise<void> {
        this.sets['error'] = v;
        return Promise.resolve();
    }
    setBaseCommitSha(_id: string, _u: string, v: string): Promise<void> {
        this.row = { ...this.row, base_commit_sha: v };
        return Promise.resolve();
    }
    setAnalysisResult(_id: string, _u: string, v: unknown): Promise<void> {
        this.row = { ...this.row, analysis_result: v as PartialGenSessionRow['analysis_result'] };
        return Promise.resolve();
    }
    setGenerationId(_id: string, _u: string, v: string): Promise<void> {
        this.row = { ...this.row, generation_id: v };
        return Promise.resolve();
    }
    setConversionSpec(_id: string, _u: string, v: unknown): Promise<void> {
        this.sets['conversion_spec'] = v;
        this.row = { ...this.row, conversion_spec: v as PartialGenSessionRow['conversion_spec'] };
        return Promise.resolve();
    }
}

function svcWith(
    row: PartialGenSessionRow,
    deps: PartialGenServiceDeps = {},
): { svc: PartialGenService; fake: FakeRepo } {
    const fake = new FakeRepo(row);
    const svc = new PartialGenService(fake as unknown as PartialGenRepository, deps);
    return { svc, fake };
}

interface WalletCheck {
    has_enough_balance: boolean;
    estimated_credits: number;
    estimated_cost_cents: number;
    estimate_source: string;
    sample_size: number;
    wallet_total_credits: number;
    payg_enabled: boolean;
    classifier_cost_cents: number;
}

/** Fake BillingService exposing only estimateAndCheckWallet (what confirm uses). */
class FakeBilling {
    public lastParams: { userId: string; projectId: string | null; prompt?: string } | null = null;
    constructor(private readonly outcome: Partial<WalletCheck> | Error) {}
    estimateAndCheckWallet(params: { userId: string; projectId: string | null; prompt?: string }): Promise<WalletCheck> {
        this.lastParams = params;
        if (this.outcome instanceof Error) return Promise.reject(this.outcome);
        return Promise.resolve({
            has_enough_balance: true,
            estimated_credits: 0,
            estimated_cost_cents: 0,
            estimate_source: 'classifier',
            sample_size: 0,
            wallet_total_credits: 0,
            payg_enabled: false,
            classifier_cost_cents: 0,
            ...this.outcome,
        });
    }
}

function billingDep(outcome: Partial<WalletCheck> | Error): { dep: PartialGenServiceDeps; fake: FakeBilling } {
    const fake = new FakeBilling(outcome);
    return { dep: { billing: fake as unknown as NonNullable<PartialGenServiceDeps['billing']> }, fake };
}

/** Captured terminal write onto the owning `projects` row. */
interface ProjectTerminalWrite {
    projectId: string;
    status: string;
    termination_reason: string;
    artifact_url?: string;
}

/** Fake ProjectsRepository exposing only updateOnTermination (what generate uses). */
class FakeProjects {
    public writes: ProjectTerminalWrite[] = [];
    public shouldThrow = false;
    updateOnTermination(
        projectId: string,
        update: { status: string; termination_reason: string; artifact_url?: string },
    ): Promise<void> {
        if (this.shouldThrow) return Promise.reject(new Error('projects row unreachable'));
        this.writes.push({ projectId, ...update });
        return Promise.resolve();
    }
}

function projectsDep(): { dep: PartialGenServiceDeps; fake: FakeProjects } {
    const fake = new FakeProjects();
    return { dep: { projects: fake as unknown as NonNullable<PartialGenServiceDeps['projects']> }, fake };
}

async function errOf(p: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown> }> {
    try {
        await p;
        return {};
    } catch (e) {
        return e as { code?: string; statusCode?: number; details?: Record<string, unknown> };
    }
}

async function codeOf(p: Promise<unknown>): Promise<string> {
    try {
        await p;
        return 'NO_THROW';
    } catch (e) {
        return (e as { code?: string }).code ?? 'NO_CODE';
    }
}

describe('PartialGenService.submitUnderstanding', () => {
    it('persists the gap, plans questions, and advances analyzed → interviewing', async () => {
        const { svc, fake } = svcWith(makeRow({ status: 'analyzed' }));
        const step = await svc.submitUnderstanding(SID, USER, { gap: frontendGap, overrides: null });

        expect(step.status).toBe('interviewing');
        expect(step.done).toBe(false);
        expect(step.questions.map((q) => q.slot_id)).toEqual(['frontend_framework']); // no over-asking
        expect(step.questions[0]?.why).toContain('fastapi'); // grounded in detected facts
        expect(fake.row.status).toBe('interviewing');
        expect(fake.sets['gap_target']).toMatchObject({ kind: 'web_frontend' });
        expect(fake.sets['questions']).toBeDefined();
        // No overrides passed → not persisted.
        expect(fake.sets['understanding_overrides']).toBeUndefined();
    });

    it('persists understanding_overrides when provided', async () => {
        const { svc, fake } = svcWith(makeRow({ status: 'analyzed' }));
        await svc.submitUnderstanding(SID, USER, {
            gap: frontendGap,
            overrides: { project_type: 'backend' },
        });
        expect(fake.sets['understanding_overrides']).toMatchObject({ project_type: 'backend' });
    });

    it('rejects a session that has not been analyzed (no analysis_result)', async () => {
        const { svc, fake } = svcWith(makeRow({ status: 'created', analysis_result: null }));
        expect(await codeOf(svc.submitUnderstanding(SID, USER, { gap: frontendGap, overrides: null }))).toBe(
            'PARTIAL_GEN_NOT_ANALYZED',
        );
        expect(fake.row.status).toBe('created'); // unchanged
    });

    it('rejects an illegal state transition (analysis present but wrong status)', async () => {
        // `generating` cannot move to understanding_confirmed.
        const { svc } = svcWith(makeRow({ status: 'generating' }));
        expect(await codeOf(svc.submitUnderstanding(SID, USER, { gap: frontendGap, overrides: null }))).toBe(
            'PARTIAL_GEN_INVALID_STATE',
        );
    });

    it('404s when the session is missing / not owned', async () => {
        const { svc } = svcWith(makeRow({ status: 'analyzed' }));
        expect(await codeOf(svc.submitUnderstanding('other-sess', USER, { gap: frontendGap, overrides: null }))).toBe(
            'PARTIAL_GEN_SESSION_NOT_FOUND',
        );
        expect(await codeOf(svc.submitUnderstanding(SID, 'other-user', { gap: frontendGap, overrides: null }))).toBe(
            'PARTIAL_GEN_SESSION_NOT_FOUND',
        );
    });

    // BUG B regression: the FE used to hard-null `module_spec` for any gap
    // kind other than 'module', so a free-text ask typed alongside e.g. a
    // `web_frontend` scope card never reached the session at all. Pin that
    // the service's own gap_target -> DB mapping is a plain pass-through —
    // it must not re-introduce that drop on the backend side.
    it('persists a non-null module_spec verbatim on a non-module gap kind', async () => {
        const { svc, fake } = svcWith(makeRow({ status: 'analyzed' }));
        await svc.submitUnderstanding(SID, USER, {
            gap: { kind: 'web_frontend', summary: 'Build the UI', module_spec: 'Just add a simple About page' },
            overrides: null,
        });
        expect(fake.sets['gap_target']).toMatchObject({
            kind: 'web_frontend',
            module_spec: 'Just add a simple About page',
        });
    });

    it('allows re-confirming understanding from interviewing (re-pick the gap)', async () => {
        const { svc, fake } = svcWith(makeRow({ status: 'interviewing' }));
        const step = await svc.submitUnderstanding(SID, USER, {
            gap: { kind: 'web_backend', summary: 'switch', module_spec: null },
            overrides: null,
        });
        expect(step.status).toBe('interviewing');
        expect(fake.sets['gap_target']).toMatchObject({ kind: 'web_backend' });
    });
});

describe('PartialGenService.submitAnswers', () => {
    function interviewing(over: Partial<PartialGenSessionRow> = {}): { svc: PartialGenService; fake: FakeRepo } {
        return svcWith(makeRow({ status: 'interviewing', gap_target: frontendGap, ...over }));
    }

    it('converges to a spec summary and stays interviewing (spec frozen only at confirm)', async () => {
        const { svc, fake } = interviewing();
        const step = await svc.submitAnswers(SID, USER, [
            { slot_id: 'frontend_framework', value: 'nextjs', skipped: false },
        ]);
        expect(step.done).toBe(true);
        expect(step.status).toBe('interviewing');
        expect(step.specSummary?.will_build[0]).toMatch(/nextjs/i);
        expect(fake.sets['answers']).toHaveLength(1);
    });

    // The wizard's Confirm step only renders the credit row when the value is > 0.
    // `assembleSpec` defaulted estimated_credits to 0 and no interview-time caller
    // ever passed one, so the persisted converged_summary always carried 0 and the
    // user was asked to commit without ever being shown a price — the real figure
    // was computed by /confirm, i.e. AFTER the commit.
    it('carries the real credit estimate in the converged summary, before confirm', async () => {
        const { dep, fake: billing } = billingDep({ has_enough_balance: true, estimated_credits: 7 });
        const { svc, fake } = svcWith(
            makeRow({ status: 'interviewing', gap_target: frontendGap }),
            dep,
        );
        const step = await svc.submitAnswers(SID, USER, [
            { slot_id: 'frontend_framework', value: 'nextjs', skipped: false },
        ]);
        expect(step.done).toBe(true);
        expect(step.specSummary?.estimated_credits).toBe(7);
        // And the PERSISTED summary too — a reload before confirm must show it.
        expect(
            (fake.sets['converged_spec_summary'] as { estimated_credits: number }).estimated_credits,
        ).toBe(7);
        // Same prompt-carrying preflight the confirm gate uses, so the number the
        // user sees pre-commit cannot differ from the one charged at confirm.
        expect(billing.lastParams?.projectId).toBe('proj-1');
        expect((billing.lastParams?.prompt ?? '').length).toBeGreaterThan(0);
    });

    it('still converges with a zero estimate when billing is unwired', async () => {
        const { svc } = interviewing();
        const step = await svc.submitAnswers(SID, USER, [
            { slot_id: 'frontend_framework', value: 'nextjs', skipped: false },
        ]);
        expect(step.done).toBe(true);
        expect(step.specSummary?.estimated_credits).toBe(0);
    });

    it('records a skipped required slot as a flagged assumption', async () => {
        const { svc } = interviewing();
        const step = await svc.submitAnswers(SID, USER, [
            { slot_id: 'frontend_framework', value: null, skipped: true },
        ]);
        expect(step.done).toBe(true);
        expect(step.specSummary?.assumptions.some((a) => /skipped.*frontend framework/i.test(a))).toBe(true);
    });

    it('merges answers across rounds and converges within budget', async () => {
        const { svc, fake } = interviewing({ analysis_result: frontendAnalysis, gap_target: backendGap, answers: null });

        // Round 1: answer the coupled data-shape pair → the planner returns the rest.
        const r1 = await svc.submitAnswers(SID, USER, [
            { slot_id: 'data_entities', value: ['products'], skipped: false },
            { slot_id: 'auth', value: true, skipped: false },
        ]);
        expect(r1.done).toBe(false);
        expect(r1.questions.map((q) => q.slot_id).sort()).toEqual(['integrations']);

        // Round 2: answer the rest → converge. Merged answers accumulate to 3.
        const r2 = await svc.submitAnswers(SID, USER, [
            { slot_id: 'integrations', value: ['file_uploads'], skipped: false },
        ]);
        expect(r2.done).toBe(true);
        expect(r2.specSummary).not.toBeNull();
        expect(fake.sets['answers']).toHaveLength(3);
    });

    it('rejects malformed answers (unknown slot, type mismatch, missing value)', async () => {
        expect(
            await codeOf(
                interviewing({ gap_target: backendGap }).svc.submitAnswers(SID, USER, [
                    { slot_id: 'not_a_slot', value: 'x', skipped: false },
                ]),
            ),
        ).toBe('PARTIAL_GEN_INVALID_ANSWER');
        // `auth` is a boolean slot — a string value is invalid.
        expect(
            await codeOf(
                interviewing({ gap_target: backendGap }).svc.submitAnswers(SID, USER, [
                    { slot_id: 'auth', value: 'yes', skipped: false },
                ]),
            ),
        ).toBe('PARTIAL_GEN_INVALID_ANSWER');
        // Not skipped but no value.
        expect(
            await codeOf(
                interviewing({ gap_target: backendGap }).svc.submitAnswers(SID, USER, [
                    { slot_id: 'data_entities', value: null, skipped: false },
                ]),
            ),
        ).toBe('PARTIAL_GEN_INVALID_ANSWER');
    });

    it('requires a confirmed gap before answers', async () => {
        const { svc } = svcWith(makeRow({ status: 'interviewing', gap_target: null }));
        const answers: Answer[] = [{ slot_id: 'frontend_framework', value: 'nextjs', skipped: false }];
        expect(await codeOf(svc.submitAnswers(SID, USER, answers))).toBe('PARTIAL_GEN_UNDERSTANDING_REQUIRED');
    });

    it('rejects answers when the session is no longer interviewing', async () => {
        const { svc } = svcWith(makeRow({ status: 'generating', gap_target: frontendGap }));
        const answers: Answer[] = [{ slot_id: 'frontend_framework', value: 'nextjs', skipped: false }];
        expect(await codeOf(svc.submitAnswers(SID, USER, answers))).toBe('PARTIAL_GEN_INVALID_STATE');
    });
});

describe('PartialGenService.confirmScope', () => {
    const answered: Answer[] = [{ slot_id: 'frontend_framework', value: 'nextjs', skipped: false }];

    function confirmable(over: Partial<PartialGenSessionRow> = {}): PartialGenSessionRow {
        return makeRow({ status: 'interviewing', gap_target: frontendGap, answers: answered, ...over });
    }

    it('freezes the spec, stamps the estimate, and advances to scope_confirmed', async () => {
        const { dep, fake: billing } = billingDep({ has_enough_balance: true, estimated_credits: 7 });
        const { svc, fake } = svcWith(confirmable(), dep);

        const result = await svc.confirmScope(SID, USER);
        expect(result.status).toBe('scope_confirmed');
        expect(result.estimatedCredits).toBe(7);
        expect(result.specSummary.estimated_credits).toBe(7);
        expect(fake.row.status).toBe('scope_confirmed');
        // confirmed_spec persisted with the stamped estimate.
        const persisted = fake.sets['confirmed_spec'] as { summary: { estimated_credits: number } } | undefined;
        expect(persisted?.summary.estimated_credits).toBe(7);
        // Preflight was driven with the project id + a synthesized prompt.
        expect(billing.lastParams?.projectId).toBe('proj-1');
        expect(typeof billing.lastParams?.prompt).toBe('string');
        expect((billing.lastParams?.prompt ?? '').length).toBeGreaterThan(0);
    });

    it('returns a 402 INSUFFICIENT_CREDITS (greenfield shape) and does NOT advance on a shortfall', async () => {
        const { dep } = billingDep({
            has_enough_balance: false,
            estimated_credits: 50,
            wallet_total_credits: 3,
            payg_enabled: false,
        });
        const { svc, fake } = svcWith(confirmable(), dep);

        const err = await errOf(svc.confirmScope(SID, USER));
        expect(err.code).toBe('INSUFFICIENT_CREDITS');
        expect(err.statusCode).toBe(402);
        expect(err.details).toMatchObject({ estimated_credits: 50, wallet_total_credits: 3, payg_enabled: false });
        // No state change, no spec persisted — the user tops up and re-confirms.
        expect(fake.row.status).toBe('interviewing');
        expect(fake.sets['confirmed_spec']).toBeUndefined();
    });

    it('proceeds with a zero estimate when no billing is wired', async () => {
        const { svc, fake } = svcWith(confirmable());
        const result = await svc.confirmScope(SID, USER);
        expect(result.estimatedCredits).toBe(0);
        expect(result.status).toBe('scope_confirmed');
        expect(fake.row.status).toBe('scope_confirmed');
    });

    it('does not block on a billing outage (swallows the error, zero estimate)', async () => {
        const { dep } = billingDep(new Error('billing down'));
        const { svc } = svcWith(confirmable(), dep);
        const result = await svc.confirmScope(SID, USER);
        expect(result.estimatedCredits).toBe(0);
        expect(result.status).toBe('scope_confirmed');
    });

    it('is re-confirmable from scope_confirmed', async () => {
        const { dep } = billingDep({ has_enough_balance: true, estimated_credits: 4 });
        const { svc, fake } = svcWith(confirmable({ status: 'scope_confirmed' }), dep);
        const result = await svc.confirmScope(SID, USER);
        expect(result.status).toBe('scope_confirmed');
        expect(fake.row.status).toBe('scope_confirmed');
    });

    it('requires a confirmed gap, and rejects a non-interviewing session', async () => {
        expect(await codeOf(svcWith(makeRow({ status: 'interviewing', gap_target: null })).svc.confirmScope(SID, USER))).toBe(
            'PARTIAL_GEN_UNDERSTANDING_REQUIRED',
        );
        expect(await codeOf(svcWith(makeRow({ status: 'generating', gap_target: frontendGap })).svc.confirmScope(SID, USER))).toBe(
            'PARTIAL_GEN_INVALID_STATE',
        );
    });

    it('atomic freeze: a concurrent status change yields 409 and persists NOTHING', async () => {
        const { dep } = billingDep({ has_enough_balance: true, estimated_credits: 9 });
        const { svc, fake } = svcWith(confirmable(), dep);
        fake.freezeShouldFail = true; // simulate the row leaving an allowed state mid-flight

        const err = await errOf(svc.confirmScope(SID, USER));
        expect(err.code).toBe('PARTIAL_GEN_INVALID_STATE');
        expect(err.statusCode).toBe(409);
        // The single guarded UPDATE means neither the spec nor the status changed.
        expect(fake.sets['confirmed_spec']).toBeUndefined();
        expect(fake.row.status).toBe('interviewing');
    });
});

const deliverSpec: ConfirmedSpec = {
    gap_target: { kind: 'web_frontend', summary: 'Build a frontend', module_spec: null },
    partial_scope: 'web_frontend',
    resolved_slots: { frontend_framework: 'nextjs' },
    summary: { will_build: ['A nextjs frontend.'], will_modify: [], assumptions: [], estimated_credits: 5 },
    module_spec: null,
};

function snapshotWith(files: Record<string, string>): Buffer {
    const zip = new AdmZip();
    for (const [p, c] of Object.entries(files)) zip.addFile(p, Buffer.from(c));
    return zip.toBuffer();
}

/** Fake GitHubService exposing the partial-gen methods (token + push + PR). */
interface PushArgs {
    userId: string;
    projectId: string;
    baseSha: string;
    gap: string;
    slug: string;
    files: Map<string, { content: string; encoding?: 'utf-8' | 'base64' }>;
    deletions?: string[];
    commitMessage: string;
}
interface PrArgs {
    head: string;
    base: string;
    commitSha: string;
    filesNew?: number;
    filesModified?: number;
    filesDeleted?: number;
}

class FakeGithub {
    public pushArgs: PushArgs | null = null;
    public prArgs: PrArgs | null = null;
    // generate() resolves a token (null ⇒ public-repo fallback).
    public getTokenForUser = (): Promise<string | null> => Promise.resolve(null);
    public pushToBranch = (args: PushArgs): Promise<{ sha: string; branch: string; commitUrl: string; filesChanged: number; baseSha: string }> => {
        this.pushArgs = args;
        return Promise.resolve({
            sha: 'commit-1',
            branch: 'microdolphin/web-frontend-app-7fd1a60b',
            commitUrl: 'https://github.com/octo/app/commit/commit-1',
            filesChanged: args.files.size + (args.deletions?.length ?? 0),
            baseSha: args.baseSha,
        });
    };
    public openPullRequest = (args: PrArgs): Promise<Delivery> => {
        this.prArgs = args;
        return Promise.resolve({
            mode: 'pull_request',
            branch: args.head,
            commit_sha: args.commitSha,
            pr_url: 'https://github.com/octo/app/pull/1',
            pr_number: 1,
            compare_url: 'https://github.com/octo/app/compare/main...x',
            files_new: args.filesNew ?? 0,
            files_modified: args.filesModified ?? 0,
            files_deleted: args.filesDeleted ?? 0,
        });
    };
    // Convert-mode delivery primitives.
    public createRepoArgs: { name: string; isPrivate?: boolean; autoInit?: boolean } | null = null;
    public pushCodeFiles: Map<string, { content: string; encoding?: 'utf-8' | 'base64' }> | null = null;
    public createRepository = (
        _userId: string,
        _projectId: string,
        options: { name: string; description?: string; isPrivate?: boolean; autoInit?: boolean },
    ): Promise<{ name: string; fullName: string; htmlUrl: string; defaultBranch: string }> => {
        this.createRepoArgs = options;
        return Promise.resolve({
            name: options.name,
            fullName: `octo/${options.name}`,
            htmlUrl: `https://github.com/octo/${options.name}`,
            defaultBranch: 'main',
        });
    };
    public pushCode = (
        _userId: string,
        _projectId: string,
        files: Map<string, { content: string; encoding?: 'utf-8' | 'base64' }>,
        _msg: string,
    ): Promise<{ sha: string; commitUrl: string; filesChanged: number }> => {
        this.pushCodeFiles = files;
        return Promise.resolve({ sha: 'convert-commit-1', commitUrl: 'x', filesChanged: files.size });
    };
}

function githubDeliverDep(github: FakeGithub): PartialGenServiceDeps {
    return { github: github as unknown as NonNullable<PartialGenServiceDeps['github']> };
}

function execReturning(diff: string, others = '') {
    return (cmd: string): Promise<{ stdout: string }> =>
        Promise.resolve({ stdout: cmd.includes('ls-files') ? others : diff });
}

describe('PartialGenService.deliver', () => {
    function deliverable(over: Partial<PartialGenSessionRow> = {}): PartialGenSessionRow {
        return makeRow({
            status: 'generated',
            confirmed_spec: deliverSpec,
            base_commit_sha: '7fd1a60bdeadbeef',
            source_repo_full_name: 'octo/app',
            source_branch: 'main',
            generation_id: 'gen-1',
            ...over,
        });
    }

    it('collects, pushes, opens a PR, persists delivery, and advances to delivered', async () => {
        const github = new FakeGithub();
        const { svc, fake } = svcWith(deliverable(), githubDeliverDep(github));
        const res = await svc.deliver(SID, USER, {
            exec: execReturning('M\tsrc/page.tsx'),
            snapshot: () => Promise.resolve(snapshotWith({ 'src/page.tsx': 'export default 1' })),
        });
        expect(res.status).toBe('delivered');
        expect(res.delivery.mode).toBe('pull_request');
        expect(res.delivery.pr_url).toBe('https://github.com/octo/app/pull/1');
        expect(fake.row.status).toBe('delivered');
        expect(fake.sets['delivery']).toBeDefined();
        // pushToBranch got the change-set, base sha, and gap.
        expect(github.pushArgs?.baseSha).toBe('7fd1a60bdeadbeef');
        expect(github.pushArgs?.gap).toBe('web_frontend');
        expect(github.pushArgs?.files.has('src/page.tsx')).toBe(true);
        // PR base = the source branch.
        expect(github.prArgs?.base).toBe('main');
    });

    it('is idempotent — returns the existing delivery without pushing', async () => {
        const existing: Delivery = {
            mode: 'pull_request',
            branch: 'b',
            commit_sha: 'c',
            pr_url: 'https://github.com/octo/app/pull/9',
            pr_number: 9,
            compare_url: 'cu',
            files_new: 1,
            files_modified: 0,
            files_deleted: 0,
        };
        const github = new FakeGithub();
        const { svc } = svcWith(deliverable({ delivery: existing, status: 'delivered' }), githubDeliverDep(github));
        const res = await svc.deliver(SID, USER, {
            exec: execReturning(''),
            snapshot: () => Promise.resolve(Buffer.alloc(0)),
        });
        expect(res.delivery.pr_url).toBe('https://github.com/octo/app/pull/9');
        expect(github.pushArgs).toBeNull(); // no push happened
    });

    it('rejects an empty change-set with 422', async () => {
        const { svc } = svcWith(deliverable(), githubDeliverDep(new FakeGithub()));
        expect(
            await codeOf(svc.deliver(SID, USER, { exec: execReturning(''), snapshot: () => Promise.resolve(Buffer.alloc(0)) })),
        ).toBe('PARTIAL_GEN_EMPTY_CHANGESET');
    });

    it('rejects a non-generated session', async () => {
        const { svc } = svcWith(deliverable({ status: 'interviewing' }), githubDeliverDep(new FakeGithub()));
        expect(
            await codeOf(
                svc.deliver(SID, USER, {
                    exec: execReturning('M\ta.ts'),
                    snapshot: () => Promise.resolve(snapshotWith({ 'a.ts': 'x' })),
                }),
            ),
        ).toBe('PARTIAL_GEN_INVALID_STATE');
    });

    it('rejects when not deliverable (no confirmed spec)', async () => {
        const { svc } = svcWith(deliverable({ confirmed_spec: null }), githubDeliverDep(new FakeGithub()));
        expect(
            await codeOf(svc.deliver(SID, USER, { exec: execReturning('M\ta'), snapshot: () => Promise.resolve(Buffer.alloc(0)) })),
        ).toBe('PARTIAL_GEN_NOT_DELIVERABLE');
    });

    it('marks delivery_failed when the push throws', async () => {
        const github = new FakeGithub();
        github.pushToBranch = () => Promise.reject(new Error('push boom'));
        const { svc, fake } = svcWith(deliverable(), githubDeliverDep(github));
        await expect(
            svc.deliver(SID, USER, {
                exec: execReturning('M\tsrc/x.ts'),
                snapshot: () => Promise.resolve(snapshotWith({ 'src/x.ts': 'y' })),
            }),
        ).rejects.toThrow('push boom');
        expect(fake.row.status).toBe('delivery_failed');
        // An unclassified failure (network, GitHub 5xx) stays retryable.
        expect((fake.sets['error'] as { retryable: boolean }).retryable).toBe(true);
    });

    // A pre-push secret-scan block is DETERMINISTIC: the same change-set scans the
    // same way every time, so offering "Retry" walked the user into a loop that
    // could never terminate. The error declares retryable=false; deliver must
    // honour it rather than hardcode true.
    it('records a secret-scan block as NOT retryable', async () => {
        const github = new FakeGithub();
        github.pushToBranch = () =>
            Promise.reject(new GitHubSecretScanError(['src/config.ts:3'], false));
        const { svc, fake } = svcWith(deliverable(), githubDeliverDep(github));
        await expect(
            svc.deliver(SID, USER, {
                exec: execReturning('M\tsrc/x.ts'),
                snapshot: () => Promise.resolve(snapshotWith({ 'src/x.ts': 'y' })),
            }),
        ).rejects.toThrow(GitHubSecretScanError);
        expect(fake.row.status).toBe('delivery_failed');
        expect((fake.sets['error'] as { retryable: boolean }).retryable).toBe(false);
    });
});

// ── B-M1-31: M1 web slice end-to-end (orchestration; externals faked) ─────────
describe('PartialGenService — M1 web slice end-to-end', () => {
    const fastapiAnalysis: AnalysisResult = {
        stack: {
            languages: ['python'],
            frameworks: ['fastapi'],
            package_manager: 'pip',
            database: 'postgresql',
            styling: null,
            deploy_target: null,
            confidence: 0.95,
        },
        project_type: 'backend',
        workspaces: [{ path: '.', kind: 'backend', framework: 'fastapi' }],
        present: {
            routes: [
                { method: 'GET', path: '/users', handler_ref: 'app/main.py' },
                { method: 'POST', path: '/auth/login', handler_ref: 'app/auth.py' },
            ],
            client_calls: [],
            db_schema: [{ table: 'users', columns: ['id', 'email'] }],
            auth: { scheme: 'jwt', ref: 'app/auth.py' },
            modules: ['users', 'auth'],
        },
        missing: [{ kind: 'web_frontend', summary: 'No frontend', confidence: 0.9, rationale: 'backend only' }],
        runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
    };

    function e2eDeps(github: FakeGithub): { deps: PartialGenServiceDeps } {
        const pipeline = {
            prepareForGeneration: () =>
                Promise.resolve({
                    baseCommitSha: '7fd1a60bdeadbeef',
                    partialAnalysis: { baseCommitSha: '7fd1a60bdeadbeef', analysis: fastapiAnalysis },
                }),
            runGenerationInWarmContainer: () =>
                Promise.resolve({
                    ok: true,
                    blocked: false,
                    blockReason: null,
                    cancelled: false,
                    engines: ['anton'],
                    containerId: 'c1',
                    previewPort: 8101,
                    previewUrl: 'http://localhost:8101',
                    zipKey: 'z1',
                    perEngine: [],
                }),
        };
        const billing = new FakeBilling({ has_enough_balance: true, estimated_credits: 7 });
        return {
            deps: {
                pipeline: pipeline as unknown as NonNullable<PartialGenServiceDeps['pipeline']>,
                github: github as unknown as NonNullable<PartialGenServiceDeps['github']>,
                billing: billing as unknown as NonNullable<PartialGenServiceDeps['billing']>,
            },
        };
    }

    it('drives created → analyzed → interviewing → scope_confirmed → generated → delivered with a seam-scoped change-set', async () => {
        const github = new FakeGithub();
        const { deps } = e2eDeps(github);
        const { svc, fake } = svcWith(
            makeRow({ status: 'created', source_repo_full_name: 'octo/fastapi-app', source_branch: 'main' }),
            deps,
        );

        // 1. analyze (clone + static analysis) → analyzed
        await svc.analyze(SID, USER, () => undefined);
        expect(fake.row.status).toBe('analyzed');
        expect(fake.row.analysis_result).toBeTruthy();
        expect(fake.row.base_commit_sha).toBe('7fd1a60bdeadbeef');

        // 2. understanding (pick the gap) → interviewing
        const u = await svc.submitUnderstanding(SID, USER, {
            gap: { kind: 'web_frontend', summary: 'Build a frontend for the API', module_spec: null },
            overrides: null,
        });
        expect(u.status).toBe('interviewing');
        expect(u.questions.map((q) => q.slot_id)).toContain('frontend_framework');

        // 3. answers → converges to a spec summary
        const a = await svc.submitAnswers(SID, USER, [{ slot_id: 'frontend_framework', value: 'nextjs', skipped: false }]);
        expect(a.done).toBe(true);

        // 4. confirm (freeze + preflight) → scope_confirmed
        const c = await svc.confirmScope(SID, USER);
        expect(c.status).toBe('scope_confirmed');
        expect(c.estimatedCredits).toBe(7);

        // 5. generate (warm-container partial run) → generated + preview
        const g = await svc.generate(SID, USER, { llmEnv: {} });
        expect(g.status).toBe('generated');
        expect(g.previewUrl).toBe('http://localhost:8101');
        expect(fake.row.status).toBe('generated');

        // 6. deliver (collect change-set → push → PR) → delivered
        const d = await svc.deliver(SID, USER, {
            exec: execReturning('A\tsrc/app/page.tsx\nA\tsrc/lib/api.ts'),
            snapshot: () =>
                Promise.resolve(
                    snapshotWith({
                        'src/app/page.tsx': 'fetch("/users")',
                        'src/lib/api.ts': 'export const api = 1',
                        // a stray unchanged repo file must NOT be in the change-set:
                        'app/main.py': '@app.get("/users")',
                    }),
                ),
        });
        expect(d.status).toBe('delivered');
        expect(fake.row.status).toBe('delivered');
        expect(d.delivery.mode).toBe('pull_request');

        // The PR change-set is SEAM-SCOPED: only the 2 new frontend files, NOT the
        // whole tree (app/main.py is unchanged → excluded).
        expect(github.pushArgs?.files.size).toBe(2);
        expect(github.pushArgs?.files.has('src/app/page.tsx')).toBe(true);
        expect(github.pushArgs?.files.has('app/main.py')).toBe(false);
        expect(github.pushArgs?.gap).toBe('web_frontend');
    });
});

describe('PartialGenService.markCancelled', () => {
    it('flips an active session to cancelled', async () => {
        const { svc, fake } = svcWith(makeRow({ status: 'generating' }));
        const row = await svc.markCancelled(SID, USER);
        expect(row?.status).toBe('cancelled');
        expect(fake.row.status).toBe('cancelled');
    });
    it('is a no-op on an already-terminal session', async () => {
        const { svc, fake } = svcWith(makeRow({ status: 'delivered' }));
        expect(await svc.markCancelled(SID, USER)).toBeNull();
        expect(fake.row.status).toBe('delivered');
    });
    it('returns null for a non-owner', async () => {
        const { svc } = svcWith(makeRow({ status: 'analyzing' }));
        expect(await svc.markCancelled(SID, 'someone-else')).toBeNull();
    });
});

describe('PartialGenService.analyze — cooperative cancel', () => {
    it('throws PARTIAL_GEN_CANCELLED and never advances to analyzed when pre-aborted', async () => {
        let released: string | null = null;
        const pipeline = {
            prepareForGeneration: () =>
                Promise.resolve({
                    baseCommitSha: 'deadbeef',
                    partialAnalysis: { baseCommitSha: 'deadbeef', analysis: {} },
                }),
            releaseProjectContainer: (projectId: string) => {
                released = projectId;
                return Promise.resolve();
            },
        };
        const { svc, fake } = svcWith(
            makeRow({ status: 'created', source_repo_full_name: 'octo/api', source_branch: 'main' }),
            {
                pipeline: pipeline as unknown as NonNullable<PartialGenServiceDeps['pipeline']>,
                github: new FakeGithub() as unknown as NonNullable<PartialGenServiceDeps['github']>,
            },
        );

        const ac = new AbortController();
        ac.abort();
        await expect(svc.analyze(SID, USER, () => undefined, ac.signal)).rejects.toMatchObject({
            code: 'PARTIAL_GEN_CANCELLED',
        });
        // Status was moved to 'analyzing' but the cancel gate fired before the
        // 'analyzed' transition — it must NOT have completed.
        expect(fake.row.status).not.toBe('analyzed');
        // The cancel gate tore down the (registered) project container.
        expect(released).toBe(fake.row.project_id);
    });
});

// ── Web<->App conversion (mode='convert') ─────────────────────────────────────
describe('PartialGenService — convert mode', () => {
    // Empty apiKey ⇒ chatCompletions throws synchronously (no network) ⇒
    // buildConversionSpec falls back to a static brief. Deterministic in tests.
    const noLlm = { apiKey: '', model: '', appUrl: '', timeoutMs: 1000 };

    const mobileSpec: ConversionSpec = {
        direction: 'web-to-app',
        sourcePlatform: 'web',
        targetPlatform: 'mobile',
        targetScaffold: 'mobile',
        sourceStack: 'Next.js + Tailwind CSS',
        purpose: 'A demo product.',
        audience: null,
        keyScreens: ['Home'],
        screens: [],
        componentInventory: [],
        notableFeatures: [],
        designPhilosophy: { palette: [], typography: null, styleKeywords: [], spacing: null, tone: null, primaryColor: null, textColor: null, backgroundColor: null, headerColor: null, itemLabelColor: null, chipColor: null, chipTextColor: null, itemColors: [], componentStyle: { card: null, chip: null, subtitle: null, shadow: null, typography: null } },
        sourceData: [],
        sourceDataFiles: [],
        notableCopy: [],
        needsData: false,
        sourceHasNoUi: false,
        userPrompt: null,
        notes: null,
    };

    interface ConvertCalls {
        prepareSpec: { partial?: { sampleDesign?: boolean } } | null;
        introspected: boolean;
        genSpec: { platform?: string; partial?: unknown } | null;
    }
    function convertPipeline(): { pipeline: NonNullable<PartialGenServiceDeps['pipeline']>; calls: ConvertCalls } {
        const calls: ConvertCalls = { prepareSpec: null, introspected: false, genSpec: null };
        const pipeline = {
            prepareForGeneration: (spec: { partial?: { sampleDesign?: boolean } }) => {
                calls.prepareSpec = spec;
                return Promise.resolve({
                    containerId: 'c-convert',
                    partialAnalysis: {
                        baseCommitSha: 'sha-convert',
                        analysis: frontendAnalysis,
                        sampledFiles: [{ path: 'tailwind.config.ts', content: 'export default {}' }],
                    },
                });
            },
            introspectClonedRuntime: () => {
                calls.introspected = true;
                return Promise.resolve({ ran: true, services_started: [], health: [] });
            },
            runGenerationInWarmContainer: (spec: { platform?: string; partial?: unknown }) => {
                calls.genSpec = spec;
                return Promise.resolve({
                    ok: true,
                    blocked: false,
                    blockReason: null,
                    cancelled: false,
                    engines: [spec.platform === 'mobile' ? 'dax' : 'anton'],
                    containerId: 'c-convert',
                    previewPort: 8200,
                    previewUrl: spec.platform === 'mobile' ? null : 'http://localhost:8200',
                    zipKey: 'z',
                    perEngine: [],
                    timedOut: false,
                });
            },
        };
        return { pipeline: pipeline as unknown as NonNullable<PartialGenServiceDeps['pipeline']>, calls };
    }

    it('analyze requests design sampling, skips runtime introspection, and persists a ConversionSpec', async () => {
        const { pipeline, calls } = convertPipeline();
        const { svc, fake } = svcWith(
            makeRow({ status: 'created', mode: 'convert', source_repo_full_name: 'octo/mysite', analysis_result: null }),
            { pipeline, github: new FakeGithub() as unknown as NonNullable<PartialGenServiceDeps['github']> },
        );

        await svc.analyze(SID, USER, () => undefined, undefined, noLlm);

        expect(fake.row.status).toBe('analyzed');
        // Design sampling was requested; runtime introspection was skipped.
        expect(calls.prepareSpec?.partial?.sampleDesign).toBe(true);
        expect(calls.introspected).toBe(false);
        // A ConversionSpec was derived (web source → mobile target) and persisted.
        const persisted = fake.sets['conversion_spec'] as ConversionSpec | undefined;
        expect(persisted?.direction).toBe('web-to-app');
        expect(persisted?.targetPlatform).toBe('mobile');
        expect(fake.row.conversion_spec?.targetPlatform).toBe('mobile');
    });

    it('convert-confirm runs the billing preflight and advances analyzed → scope_confirmed', async () => {
        const { dep, fake: billing } = billingDep({ has_enough_balance: true, estimated_credits: 12 });
        const { svc, fake } = svcWith(makeRow({ status: 'analyzed', mode: 'convert', conversion_spec: mobileSpec }), dep);

        const res = await svc.convertConfirm(SID, USER);
        expect(res.status).toBe('scope_confirmed');
        expect(res.estimatedCredits).toBe(12);
        expect(fake.row.status).toBe('scope_confirmed');
        // The conversion prompt was used as the cost prompt.
        expect((billing.lastParams?.prompt ?? '').length).toBeGreaterThan(0);
    });

    it('convert-confirm returns 402 and does NOT advance on a shortfall', async () => {
        const { dep } = billingDep({ has_enough_balance: false, estimated_credits: 99, wallet_total_credits: 1 });
        const { svc, fake } = svcWith(makeRow({ status: 'analyzed', mode: 'convert', conversion_spec: mobileSpec }), dep);
        const err = await errOf(svc.convertConfirm(SID, USER));
        expect(err.code).toBe('INSUFFICIENT_CREDITS');
        expect(err.statusCode).toBe(402);
        expect(fake.row.status).toBe('analyzed');
    });

    it('convert-confirm rejects an extend session with 409', async () => {
        const { svc } = svcWith(makeRow({ status: 'analyzed', mode: 'extend' }));
        expect(await codeOf(svc.convertConfirm(SID, USER))).toBe('PARTIAL_GEN_NOT_CONVERT');
    });

    it('generate takes the greenfield path (platform set, NO partial field)', async () => {
        const { pipeline, calls } = convertPipeline();
        const { svc, fake } = svcWith(
            makeRow({ status: 'scope_confirmed', mode: 'convert', conversion_spec: mobileSpec, generation_id: 'gen-1' }),
            { pipeline },
        );

        const g = await svc.generate(SID, USER, { llmEnv: {} });
        expect(g.status).toBe('generated');
        expect(fake.row.status).toBe('generated');
        // Greenfield in the target stack: platform is passed, partial is absent.
        expect(calls.genSpec?.platform).toBe('mobile');
        expect(calls.genSpec?.partial).toBeUndefined();
    });

    it('deliver creates a NEW <source>-app repo and pushes the full tree', async () => {
        const github = new FakeGithub();
        const { svc, fake } = svcWith(
            makeRow({
                status: 'generated',
                mode: 'convert',
                conversion_spec: mobileSpec,
                source_repo_full_name: 'octo/mysite',
                base_commit_sha: null,
                confirmed_spec: null,
            }),
            githubDeliverDep(github),
        );

        const res = await svc.deliver(SID, USER, {
            exec: execReturning(''),
            snapshot: () =>
                Promise.resolve(
                    snapshotWith({ 'app/index.tsx': 'export default 1', 'package.json': '{}' }),
                ),
        });

        expect(res.status).toBe('delivered');
        expect(res.delivery.mode).toBe('branch_only');
        expect(res.delivery.new_repo_url).toBe('https://github.com/octo/mysite-app');
        expect(res.delivery.pr_url).toBeNull();
        expect(fake.row.status).toBe('delivered');
        // Named <source>-<app|web>, private, and the full tree was pushed.
        expect(github.createRepoArgs?.name).toBe('mysite-app');
        expect(github.createRepoArgs?.isPrivate).toBe(true);
        expect(github.pushCodeFiles?.has('app/index.tsx')).toBe(true);
        expect(github.pushCodeFiles?.has('package.json')).toBe(true);
    });

    it('the extend interview endpoints reject a convert session with 409', async () => {
        const { svc } = svcWith(makeRow({ status: 'analyzed', mode: 'convert', gap_target: frontendGap }));
        expect(await codeOf(svc.submitAnswers(SID, USER, [{ slot_id: 'frontend_framework', value: 'x', skipped: false }]))).toBe(
            'PARTIAL_GEN_NOT_APPLICABLE_IN_CONVERT',
        );
        expect(await codeOf(svc.submitUnderstanding(SID, USER, { gap: frontendGap, overrides: null }))).toBe(
            'PARTIAL_GEN_NOT_APPLICABLE_IN_CONVERT',
        );
        expect(await codeOf(svc.confirmScope(SID, USER))).toBe('PARTIAL_GEN_NOT_APPLICABLE_IN_CONVERT');
    });
});

// ── The owning `projects` row must leave 'generating' ─────────────────────────
// Regression: a finished convert only advanced partial_gen_sessions, so
// projects.status stayed 'generating' and the dashboard badge read "Generating"
// forever. generate() now mirrors the composer's terminal write for both modes.
describe('PartialGenService.generate — owning project terminal status', () => {
    type PipelineOutcome =
        | { kind: 'ok'; zipKey: string | null }
        | { kind: 'failed' }
        | { kind: 'cancelled' }
        | { kind: 'throws' };

    function pipelineFor(outcome: PipelineOutcome): NonNullable<PartialGenServiceDeps['pipeline']> {
        const pipeline = {
            runGenerationInWarmContainer: () => {
                if (outcome.kind === 'throws') return Promise.reject(new Error('warm pool exhausted'));
                return Promise.resolve({
                    ok: outcome.kind === 'ok',
                    blocked: false,
                    blockReason: null,
                    cancelled: outcome.kind === 'cancelled',
                    engines: ['anton'],
                    containerId: 'c1',
                    previewPort: 8300,
                    previewUrl: 'http://localhost:8300',
                    zipKey: outcome.kind === 'ok' ? outcome.zipKey : null,
                    perEngine: [],
                });
            },
            getTokenForUser: () => Promise.resolve('t'),
        };
        return pipeline as unknown as NonNullable<PartialGenServiceDeps['pipeline']>;
    }

    const webSpec: ConversionSpec = {
        direction: 'app-to-web',
        sourcePlatform: 'mobile',
        targetPlatform: 'web',
        targetScaffold: 'web-db',
        sourceStack: 'Expo + React Native',
        purpose: 'Browse meals by category.',
        audience: null,
        keyScreens: ['Categories'],
        screens: [],
        componentInventory: [],
        notableFeatures: [],
        designPhilosophy: {
            palette: [],
            typography: null,
            styleKeywords: [],
            spacing: null,
            tone: null,
            primaryColor: null,
            textColor: null,
            backgroundColor: null,
            headerColor: null,
            itemLabelColor: null,
            chipColor: null,
            chipTextColor: null,
            itemColors: [],
            componentStyle: { card: null, chip: null, subtitle: null, shadow: null, typography: null },
        },
        sourceData: [],
        sourceDataFiles: [],
        notableCopy: [],
        needsData: true,
        sourceHasNoUi: false,
        userPrompt: null,
        notes: null,
    };

    const confirmedSpec: ConfirmedSpec = {
        gap_target: frontendGap,
        partial_scope: 'web_frontend',
        resolved_slots: { frontend_framework: 'nextjs' },
        summary: { will_build: ['A UI'], will_modify: [], assumptions: [], estimated_credits: 3 },
        module_spec: null,
    };

    function convertRow(): PartialGenSessionRow {
        return makeRow({ status: 'scope_confirmed', mode: 'convert', conversion_spec: webSpec });
    }
    function extendRow(): PartialGenSessionRow {
        return makeRow({ status: 'scope_confirmed', mode: 'extend', confirmed_spec: confirmedSpec });
    }

    it('convert success flips the project to ready/completed and records the artifact', async () => {
        const { dep, fake: projects } = projectsDep();
        const { svc, fake } = svcWith(convertRow(), { ...dep, pipeline: pipelineFor({ kind: 'ok', zipKey: 'z-1' }) });

        const g = await svc.generate(SID, USER, { llmEnv: {} });

        expect(g.status).toBe('generated');
        expect(fake.row.status).toBe('generated');
        expect(projects.writes).toEqual([
            { projectId: 'proj-1', status: 'ready', termination_reason: 'completed', artifact_url: 'z-1' },
        ]);
    });

    it('omits artifact_url when the run produced no zip', async () => {
        const { dep, fake: projects } = projectsDep();
        const { svc } = svcWith(convertRow(), { ...dep, pipeline: pipelineFor({ kind: 'ok', zipKey: null }) });

        await svc.generate(SID, USER, { llmEnv: {} });

        expect(projects.writes[0]).toEqual({ projectId: 'proj-1', status: 'ready', termination_reason: 'completed' });
    });

    it('convert pipeline failure flips the project to failed/failed_pipeline', async () => {
        const { dep, fake: projects } = projectsDep();
        const { svc, fake } = svcWith(convertRow(), { ...dep, pipeline: pipelineFor({ kind: 'failed' }) });

        const g = await svc.generate(SID, USER, { llmEnv: {} });

        expect(g.status).toBe('generation_failed');
        expect(fake.row.status).toBe('generation_failed');
        expect(projects.writes).toEqual([
            { projectId: 'proj-1', status: 'failed', termination_reason: 'failed_pipeline' },
        ]);
    });

    it('a thrown pipeline error also flips the project to failed/failed_pipeline', async () => {
        const { dep, fake: projects } = projectsDep();
        const { svc } = svcWith(convertRow(), { ...dep, pipeline: pipelineFor({ kind: 'throws' }) });

        await expect(svc.generate(SID, USER, { llmEnv: {} })).rejects.toThrow('warm pool exhausted');

        expect(projects.writes).toEqual([
            { projectId: 'proj-1', status: 'failed', termination_reason: 'failed_pipeline' },
        ]);
    });

    it('a user cancel leaves the project ready/aborted_by_user, not failed', async () => {
        const { dep, fake: projects } = projectsDep();
        const { svc } = svcWith(convertRow(), { ...dep, pipeline: pipelineFor({ kind: 'cancelled' }) });

        await svc.generate(SID, USER, { llmEnv: {} });

        expect(projects.writes).toEqual([
            { projectId: 'proj-1', status: 'ready', termination_reason: 'aborted_by_user' },
        ]);
    });

    it('extend mode flips the project the same way on success', async () => {
        const { dep, fake: projects } = projectsDep();
        const { svc, fake } = svcWith(extendRow(), { ...dep, pipeline: pipelineFor({ kind: 'ok', zipKey: 'z-2' }) });

        const g = await svc.generate(SID, USER, { llmEnv: {} });

        expect(g.status).toBe('generated');
        expect(fake.row.status).toBe('generated');
        expect(projects.writes).toEqual([
            { projectId: 'proj-1', status: 'ready', termination_reason: 'completed', artifact_url: 'z-2' },
        ]);
    });

    it('extend mode flips the project to failed on a pipeline failure', async () => {
        const { dep, fake: projects } = projectsDep();
        const { svc } = svcWith(extendRow(), { ...dep, pipeline: pipelineFor({ kind: 'failed' }) });

        await svc.generate(SID, USER, { llmEnv: {} });

        expect(projects.writes).toEqual([
            { projectId: 'proj-1', status: 'failed', termination_reason: 'failed_pipeline' },
        ]);
    });

    it('is best-effort: a failing project write does not fail a successful generation', async () => {
        const { dep, fake: projects } = projectsDep();
        projects.shouldThrow = true;
        const logged: string[] = [];
        const { svc } = svcWith(convertRow(), {
            ...dep,
            pipeline: pipelineFor({ kind: 'ok', zipKey: 'z-3' }),
            log: { error: (_o: unknown, msg: string) => logged.push(msg) } as unknown as NonNullable<
                PartialGenServiceDeps['log']
            >,
        });

        const g = await svc.generate(SID, USER, { llmEnv: {} });

        expect(g.status).toBe('generated');
        expect(logged).toContain('partial_gen_project_status_update_failed');
    });

    it('is a no-op when no projects repository is wired (back-compat)', async () => {
        const { svc, fake } = svcWith(convertRow(), { pipeline: pipelineFor({ kind: 'ok', zipKey: 'z-4' }) });
        const g = await svc.generate(SID, USER, { llmEnv: {} });
        expect(g.status).toBe('generated');
        expect(fake.row.status).toBe('generated');
    });
});
