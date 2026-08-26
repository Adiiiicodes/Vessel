// Slot-catalog tests: instantiate the slots against AnalysisResults that mirror
// the B-M1-10 fixtures (a FastAPI backend, a Next.js frontend) and assert the
// pre-filled inferred values + confidences for both M1 gap types.

import { describe, it, expect } from 'vitest';
import {
    slotsForGap,
    instantiateSlot,
    WEB_FRONTEND_SLOTS,
    WEB_BACKEND_SLOTS,
    MOBILE_BACKEND_SLOTS,
} from './slots.js';
import type { AnalysisResult, Slot } from '../types/partial-gen.types.js';

// Mirrors analyzeRepository() over the B-M1-10 FastAPI fixture.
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
            { table: 'users', columns: ['id', 'email', 'name'] },
            { table: 'orders', columns: ['id', 'user_id'] },
        ],
        auth: { scheme: 'jwt', ref: 'app/auth.py' },
        modules: ['auth', 'users'],
    },
    missing: [{ kind: 'web_frontend', summary: 'No frontend', confidence: 0.9, rationale: 'no next.config' }],
    runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
};

// Mirrors analyzeRepository() over the B-M1-10 Next.js fixture.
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

function byId(slots: Slot[], id: string): Slot | undefined {
    return slots.find((s) => s.id === id);
}

describe('slot catalog', () => {
    describe('web_frontend gap (over an existing backend)', () => {
        const slots = slotsForGap('web_frontend').map((d) => instantiateSlot(d, backendAnalysis));

        it('has the expected slot ids', () => {
            expect(slots.map((s) => s.id)).toEqual([
                'frontend_framework',
                'styling',
                'screens',
                'auth_ui',
                'design_source',
            ]);
        });

        it('frontend_framework: required, defaults to nextjs at low confidence', () => {
            const s = byId(slots, 'frontend_framework');
            expect(s?.required).toBe(true);
            expect(s?.answer_type).toBe('single_select');
            expect(s?.inferred_value).toBe('nextjs');
            expect(s?.inference_confidence).toBeCloseTo(0.6, 2);
            expect(s?.options?.map((o) => o.value)).toContain('nextjs');
        });

        it('screens: derived from the backend resources (routes + tables + modules)', () => {
            const s = byId(slots, 'screens');
            expect(s?.answer_type).toBe('multi_select');
            expect(s?.inferred_value).toEqual(expect.arrayContaining(['users', 'auth', 'orders']));
            expect((s?.inferred_value as string[]).includes('health')).toBe(false); // generic, excluded
            expect(s?.inference_confidence).toBeGreaterThanOrEqual(0.8);
            expect(s?.options?.some((o) => o.value === 'orders' && o.label === 'Orders')).toBe(true);
        });

        it('auth_ui: inferred true because the backend has a jwt auth scheme', () => {
            const s = byId(slots, 'auth_ui');
            expect(s?.answer_type).toBe('boolean');
            expect(s?.inferred_value).toBe(true);
            expect(s?.inference_confidence).toBeGreaterThan(0.8);
        });

        it('styling + design_source are optional with sane defaults', () => {
            expect(byId(slots, 'styling')?.required).toBe(false);
            expect(byId(slots, 'styling')?.inferred_value).toBe('tailwind');
            expect(byId(slots, 'design_source')?.required).toBe(false);
            expect(byId(slots, 'design_source')?.inferred_value).toBe('default');
        });
    });

    describe('web_backend gap (behind an existing frontend)', () => {
        const slots = slotsForGap('web_backend').map((d) => instantiateSlot(d, frontendAnalysis));

        it('has the expected slot ids', () => {
            expect(slots.map((s) => s.id)).toEqual([
                'endpoints',
                'data_entities',
                'auth',
                'integrations',
            ]);
        });

        it('D1: asks NOTHING about language, framework or database', () => {
            // These were *required, gain 0.9* questions whose answers the generator
            // cannot honour — under D1 every backend is Fastify + Drizzle + Neon.
            const ids = slots.map((s) => s.id);
            expect(ids).not.toContain('backend_language');
            expect(ids).not.toContain('backend_framework');
            expect(ids).not.toContain('database');
            const optionValues = slots.flatMap((s) => s.options?.map((o) => o.value) ?? []);
            expect(optionValues).not.toContain('django');
            expect(optionValues).not.toContain('mongodb');
        });

        it('data_entities: seeded from the resource segments the frontend already calls', () => {
            const s = byId(slots, 'data_entities');
            expect(s?.required).toBe(true);
            expect(s?.answer_type).toBe('multi_select');
            expect(s?.inferred_value).toEqual(expect.arrayContaining(['products', 'orders']));
            expect(s?.inference_confidence).toBeLessThan(0.7); // low enough to be asked
        });

        it('integrations: optional, empty by default', () => {
            const s = byId(slots, 'integrations');
            expect(s?.required).toBe(false);
            expect(s?.inferred_value).toEqual([]);
            expect(s?.options?.map((o) => o.value)).toEqual([
                'file_uploads',
                'email',
                'payments',
                'push',
            ]);
        });

        it('endpoints: derived from the frontend client calls (abs URL normalized to a path)', () => {
            const s = byId(slots, 'endpoints');
            expect(s?.answer_type).toBe('multi_select');
            expect(s?.inferred_value).toEqual(expect.arrayContaining(['/api/products', '/orders']));
            expect(s?.inference_confidence).toBeGreaterThanOrEqual(0.8);
        });

        it('auth: inferred false (no auth/login client call)', () => {
            const s = byId(slots, 'auth');
            expect(s?.inferred_value).toBe(false);
        });
    });

    describe('mobile_app gap (missing mobile app over an existing backend)', () => {
        const slots = slotsForGap('mobile_app').map((d) => instantiateSlot(d, backendAnalysis));

        it('has the expected slot ids', () => {
            expect(slots.map((s) => s.id)).toEqual([
                'mobile_framework',
                'screens',
                'auth_ui',
                'navigation',
                'push_notifications',
            ]);
        });

        it('mobile_framework: required single_select, defaults to expo', () => {
            const s = byId(slots, 'mobile_framework');
            expect(s?.required).toBe(true);
            expect(s?.answer_type).toBe('single_select');
            expect(s?.inferred_value).toBe('expo');
            expect(s?.inference_confidence).toBeCloseTo(0.7, 2);
            expect(s?.options?.map((o) => o.value)).toEqual(['expo', 'react_native']);
        });

        it('screens: derived from the backend resources (same inference as web frontend)', () => {
            const s = byId(slots, 'screens');
            expect(s?.answer_type).toBe('multi_select');
            expect(s?.inferred_value).toEqual(expect.arrayContaining(['users', 'auth', 'orders']));
            expect((s?.inferred_value as string[]).includes('health')).toBe(false);
            expect(s?.inference_confidence).toBeGreaterThanOrEqual(0.8);
        });

        it('auth_ui: inferred true because the backend has a jwt auth scheme', () => {
            const s = byId(slots, 'auth_ui');
            expect(s?.answer_type).toBe('boolean');
            expect(s?.inferred_value).toBe(true);
        });

        it('navigation + push_notifications are optional with sane defaults', () => {
            expect(byId(slots, 'navigation')?.required).toBe(false);
            expect(byId(slots, 'navigation')?.inferred_value).toBe('tabs');
            expect(byId(slots, 'push_notifications')?.required).toBe(false);
            expect(byId(slots, 'push_notifications')?.inferred_value).toBe(false);
        });
    });

    describe('mobile_backend gap (missing API behind an existing mobile app)', () => {
        // A local-state-only Expo app: no routes, no tables, no auth, a couple of
        // feature modules the analyzer picked up from the folder layout.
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
            present: {
                routes: [],
                client_calls: [],
                db_schema: [],
                auth: null,
                modules: ['notes', 'tags'],
            },
            missing: [{ kind: 'mobile_backend', summary: 'No backend', confidence: 0.9, rationale: 'local state only' }],
            runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
        };
        const slots = slotsForGap('mobile_backend').map((d) => instantiateSlot(d, mobileAnalysis));

        it('has the expected slot ids', () => {
            expect(slots.map((s) => s.id)).toEqual([
                'data_entities',
                'auth',
                'screens_to_wire',
                'offline_behaviour',
                'integrations',
            ]);
        });

        it('D1: asks NOTHING about language, framework or database', () => {
            const ids = slots.map((s) => s.id);
            expect(ids).not.toContain('backend_language');
            expect(ids).not.toContain('backend_framework');
            expect(ids).not.toContain('database');
            // ...and no slot offers a stack choice in its options either.
            const optionValues = slots.flatMap((s) => s.options?.map((o) => o.value) ?? []);
            expect(optionValues).not.toContain('express');
            expect(optionValues).not.toContain('postgresql');
        });

        it('data_entities: required, seeded from the detected modules at low confidence (so it gets asked)', () => {
            const s = byId(slots, 'data_entities');
            expect(s?.required).toBe(true);
            expect(s?.answer_type).toBe('multi_select');
            expect(s?.inferred_value).toEqual(expect.arrayContaining(['notes', 'tags']));
            expect(s?.inference_confidence).toBeLessThan(0.7); // below CONFIDENCE_THRESHOLD
            expect(s?.gain).toBeGreaterThan(0.9);
        });

        it('auth: false for an app with no detected auth scheme', () => {
            const s = byId(slots, 'auth');
            expect(s?.answer_type).toBe('boolean');
            expect(s?.required).toBe(true);
            expect(s?.inferred_value).toBe(false);
        });

        it('auth: true once the app already has an auth scheme', () => {
            const withAuth: AnalysisResult = {
                ...mobileAnalysis,
                present: { ...mobileAnalysis.present, auth: { scheme: 'jwt', ref: 'lib/auth.ts' } },
            };
            const s = byId(MOBILE_BACKEND_SLOTS.map((d) => instantiateSlot(d, withAuth)), 'auth');
            expect(s?.inferred_value).toBe(true);
            expect(s?.inference_confidence).toBeGreaterThanOrEqual(0.7);
        });

        it('screens_to_wire: the existing screens the PR must rewire (D4)', () => {
            const s = byId(slots, 'screens_to_wire');
            expect(s?.required).toBe(true);
            expect(s?.inferred_value).toEqual(expect.arrayContaining(['notes', 'tags']));
        });

        it('offline_behaviour + integrations are optional with sane defaults', () => {
            expect(byId(slots, 'offline_behaviour')?.required).toBe(false);
            expect(byId(slots, 'offline_behaviour')?.inferred_value).toBe('cache_reads');
            expect(byId(slots, 'integrations')?.required).toBe(false);
            expect(byId(slots, 'integrations')?.inferred_value).toEqual([]);
        });

        it('degraded-safe: a bare app with no modules still instantiates, entities very low-confidence', () => {
            const bare: AnalysisResult = {
                ...mobileAnalysis,
                present: { routes: [], client_calls: [], db_schema: [], auth: null, modules: [] },
            };
            const s = byId(MOBILE_BACKEND_SLOTS.map((d) => instantiateSlot(d, bare)), 'data_entities');
            expect(s?.inferred_value).toEqual([]);
            expect(s?.inference_confidence).toBeLessThan(0.3);
        });
    });

    describe('admin_panel gap (CRUD over an existing app) — B-M4-02', () => {
        const slots = slotsForGap('admin_panel').map((d) => instantiateSlot(d, backendAnalysis));

        it('has resources / actions / role_model', () => {
            expect(slots.map((s) => s.id)).toEqual(['resources', 'actions', 'role_model']);
        });
        it('resources: the detected models/resources (multi_select)', () => {
            const s = byId(slots, 'resources');
            expect(s?.answer_type).toBe('multi_select');
            expect(s?.required).toBe(true);
            expect(s?.inferred_value).toEqual(expect.arrayContaining(['users', 'auth', 'orders']));
        });
        it('actions: full CRUD by default', () => {
            const s = byId(slots, 'actions');
            expect(s?.inferred_value).toEqual(['list', 'create', 'edit', 'delete']);
            expect(s?.options?.map((o) => o.value)).toEqual(['list', 'create', 'edit', 'delete']);
        });
        it('role_model: required single_select defaulting to admin_only', () => {
            const s = byId(slots, 'role_model');
            expect(s?.answer_type).toBe('single_select');
            expect(s?.required).toBe(true);
            expect(s?.inferred_value).toBe('admin_only');
            expect(s?.options?.map((o) => o.value)).toEqual(['admin_only', 'roles', 'any_authenticated']);
        });
    });

    describe('module gap (a named module at a seam) — B-M4-02', () => {
        const slots = slotsForGap('module').map((d) => instantiateSlot(d, backendAnalysis));

        it('has module_surface / integration_seam', () => {
            expect(slots.map((s) => s.id)).toEqual(['module_surface', 'integration_seam']);
        });
        it('module_surface: frontend|backend|fullstack, defaults to fullstack', () => {
            const s = byId(slots, 'module_surface');
            expect(s?.options?.map((o) => o.value)).toEqual(['frontend', 'backend', 'fullstack']);
            expect(s?.inferred_value).toBe('fullstack');
        });
        it('integration_seam: required free text, low-confidence (repo-specific)', () => {
            const s = byId(slots, 'integration_seam');
            expect(s?.answer_type).toBe('text');
            expect(s?.required).toBe(true);
            expect(s?.inferred_value).toBeNull();
            expect(s?.inference_confidence).toBeLessThan(0.5);
        });
    });

    it('degraded-safe: a backend with no resources still instantiates, screens low-confidence', () => {
        const empty: AnalysisResult = {
            ...backendAnalysis,
            present: { routes: [], client_calls: [], db_schema: [], auth: null, modules: [] },
        };
        const slots = WEB_FRONTEND_SLOTS.map((d) => instantiateSlot(d, empty));
        const screens = byId(slots, 'screens');
        expect(screens?.inferred_value).toEqual([]);
        expect(screens?.inference_confidence).toBeLessThan(0.5);
        expect(byId(slots, 'auth_ui')?.inferred_value).toBe(false); // no auth detected
        expect(WEB_BACKEND_SLOTS.length).toBeGreaterThan(0);
    });
});
