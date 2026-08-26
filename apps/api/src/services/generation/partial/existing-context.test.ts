// B-M1-25 — buildExistingCodeContext serializes the analysis + frozen spec into
// the extend-mode context Anton receives.

import { describe, it, expect } from 'vitest';
import { buildExistingCodeContext } from './existing-context.js';
import type { AnalysisResult, ConfirmedSpec } from '../types/partial-gen.types.js';

const analysis: AnalysisResult = {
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
        modules: ['auth', 'users'],
    },
    missing: [{ kind: 'web_frontend', summary: 'No frontend', confidence: 0.9, rationale: 'no ui' }],
    runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
};

const spec: ConfirmedSpec = {
    gap_target: { kind: 'web_frontend', summary: 'Build a frontend for the API', module_spec: null },
    partial_scope: 'web_frontend',
    resolved_slots: {
        frontend_framework: 'nextjs',
        screens: ['users', 'auth'],
        auth_ui: true,
    },
    summary: {
        will_build: ['A new nextjs frontend styled with tailwind.', 'Screens: users, auth.'],
        will_modify: ['Integrate with your 2 existing API routes and jwt auth (no backend changes).'],
        assumptions: [],
        estimated_credits: 12,
    },
    module_spec: null,
};

describe('buildExistingCodeContext', () => {
    const ctx = buildExistingCodeContext(analysis, spec);

    it('includes the stack + project type', () => {
        expect(ctx).toContain('Project type: backend');
        expect(ctx).toContain('fastapi');
        expect(ctx).toContain('postgresql');
    });

    it('lists the existing routes, tables and auth', () => {
        expect(ctx).toContain('GET /users');
        expect(ctx).toContain('POST /auth/login');
        expect(ctx).toContain('users(id, email)');
        expect(ctx).toContain('Auth: jwt');
    });

    it('describes the missing half from the frozen spec', () => {
        expect(ctx).toContain('web_frontend');
        expect(ctx).toContain('Build a frontend for the API');
        expect(ctx).toContain('frontend framework: nextjs');
        expect(ctx).toContain('auth ui: yes');
        expect(ctx).toMatch(/Will build[\s\S]*nextjs frontend/);
        expect(ctx).toMatch(/Integrate with[\s\S]*no backend changes/);
    });

    it('renders a module spec when present', () => {
        const withModule = buildExistingCodeContext(analysis, {
            ...spec,
            gap_target: { kind: 'module', summary: 'add payments', module_spec: 'payments: stripe' },
            module_spec: 'payments: stripe',
        });
        expect(withModule).toContain('Module: payments: stripe');
    });

    // B-M2-07 — runtime augmentation.
    it('omits the runtime section when the app was not run (static-only)', () => {
        expect(ctx).not.toContain('Runtime-verified');
    });

    it('includes a runtime-verified section when the app was RUN during analysis', () => {
        const withRuntime = buildExistingCodeContext(
            {
                ...analysis,
                runtime: {
                    ran: true,
                    services_started: ['python-fastapi'],
                    health: [{ service: 'web', url: 'http://localhost:8000/', status: 'up', http_status: 200 }],
                },
            },
            spec,
        );
        expect(withRuntime).toContain('Runtime-verified');
        expect(withRuntime).toContain('web: up (HTTP 200) at http://localhost:8000/');
        expect(withRuntime).toMatch(/confirmed against a RUNNING instance/i);
    });
});

// Train #27 — admin_panel used to be scaffolded (web-crud-db) OVER the cloned
// repo's root by the pipeline before the agent ever saw this prompt. The
// pipeline no longer stages anything at an extend workspace's root, so this
// section is now the only instruction telling the model how to build the
// panel: mount in place, and reuse (never replace) the existing database.
describe('buildExistingCodeContext — admin_panel constraints', () => {
    const adminSpec: ConfirmedSpec = {
        gap_target: { kind: 'admin_panel', summary: 'Add an admin panel', module_spec: null },
        partial_scope: 'admin_panel',
        resolved_slots: {},
        summary: { will_build: [], will_modify: [], assumptions: [], estimated_credits: 5 },
        module_spec: null,
    };

    it('directs the model to mount in place instead of scaffolding a new app', () => {
        const ctx = buildExistingCodeContext(analysis, adminSpec);
        expect(ctx).toContain('Admin panel constraints');
        expect(ctx).toMatch(/do not scaffold a new app/i);
    });

    it('names the existing non-Postgres database and forbids adding a parallel one', () => {
        const ctx = buildExistingCodeContext(
            { ...analysis, stack: { ...analysis.stack, database: 'mongodb' } },
            adminSpec,
        );
        expect(ctx).toContain("existing database is mongodb");
        expect(ctx).toMatch(/do not add a parallel postgres\/drizzle/i);
    });

    it('flags a missing database instead of assuming one is needed', () => {
        const ctx = buildExistingCodeContext(
            { ...analysis, stack: { ...analysis.stack, database: null } },
            adminSpec,
        );
        expect(ctx).toMatch(/no existing database was detected/i);
    });

    it('says nothing extra for a Postgres-backed app (unaffected)', () => {
        const ctx = buildExistingCodeContext(analysis, adminSpec); // analysis.stack.database === 'postgresql'
        expect(ctx).not.toMatch(/parallel postgres/i);
        expect(ctx).not.toMatch(/no existing database was detected/i);
    });

    it('is absent entirely for a non-admin_panel gap', () => {
        const ctx = buildExistingCodeContext(analysis, spec); // web_frontend
        expect(ctx).not.toContain('Admin panel constraints');
    });
});
