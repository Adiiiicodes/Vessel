// Routing tests — source-platform classification + direction/target/scaffold
// resolution from a static AnalysisResult. Pure logic; always run.

import { describe, it, expect } from 'vitest';
import type { AnalysisResult, AuthInfo, ProjectType, Workspace } from '../../ingestion/types.js';
import { detectConversionRouting, detectSourcePlatform } from '../stack-detect.js';

function makeAnalysis(overrides: {
    project_type?: ProjectType;
    frameworks?: string[];
    styling?: string | null;
    database?: string | null;
    workspaces?: Workspace[];
    auth?: AuthInfo | null;
    routes?: number;
    tables?: number;
    confidence?: number;
}): AnalysisResult {
    const frameworks = overrides.frameworks ?? [];
    return {
        stack: {
            languages: ['typescript'],
            frameworks,
            package_manager: 'npm',
            database: overrides.database ?? null,
            styling: overrides.styling ?? null,
            deploy_target: null,
            confidence: overrides.confidence ?? 0.8,
        },
        project_type: overrides.project_type ?? 'unknown',
        workspaces: overrides.workspaces ?? [{ path: '.', kind: 'unknown', framework: frameworks[0] ?? null }],
        present: {
            routes: Array.from({ length: overrides.routes ?? 0 }, (_, i) => ({
                method: 'GET',
                path: `/r${i}`,
                handler_ref: null,
            })),
            client_calls: [],
            db_schema: Array.from({ length: overrides.tables ?? 0 }, (_, i) => ({ table: `t${i}`, columns: [] })),
            auth: overrides.auth ?? null,
            modules: [],
        },
        missing: [],
        runtime: { ran: false, services_started: [], health: [] },
    };
}

describe('detectSourcePlatform', () => {
    it('classifies a Next.js app as web', () => {
        expect(detectSourcePlatform(makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs', 'react'] }))).toBe(
            'web',
        );
    });

    it('classifies an Expo app as mobile', () => {
        expect(
            detectSourcePlatform(makeAnalysis({ project_type: 'mobile', frameworks: ['expo', 'react-native'] })),
        ).toBe('mobile');
    });

    it('classifies a monorepo with a mobile workspace as mobile', () => {
        const a = makeAnalysis({
            project_type: 'monorepo',
            frameworks: [],
            workspaces: [
                { path: 'apps/api', kind: 'backend', framework: 'express' },
                { path: 'apps/mobile', kind: 'mobile', framework: 'expo' },
            ],
        });
        expect(detectSourcePlatform(a)).toBe('mobile');
    });

    it('defaults an unknown/fullstack source to web', () => {
        expect(detectSourcePlatform(makeAnalysis({ project_type: 'fullstack', frameworks: ['nextjs', 'express'] }))).toBe(
            'web',
        );
    });
});

describe('detectConversionRouting', () => {
    it('web source → mobile target (web-to-app), mobile scaffold', () => {
        const r = detectConversionRouting(makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs'], styling: 'tailwind' }));
        expect(r).toMatchObject({
            sourcePlatform: 'web',
            targetPlatform: 'mobile',
            direction: 'web-to-app',
            targetScaffold: 'mobile',
            needsData: false,
            sourceHasNoUi: false,
        });
        expect(r.confidence).toBeGreaterThan(0.5);
    });

    it('mobile source with no data → web target, plain web scaffold', () => {
        const r = detectConversionRouting(makeAnalysis({ project_type: 'mobile', frameworks: ['expo'] }));
        expect(r).toMatchObject({
            sourcePlatform: 'mobile',
            targetPlatform: 'web',
            direction: 'app-to-web',
            targetScaffold: 'web',
            needsData: false,
        });
    });

    it('mobile source WITH auth/db → web target, web-db scaffold', () => {
        const r = detectConversionRouting(
            makeAnalysis({ project_type: 'mobile', frameworks: ['expo'], auth: { scheme: 'jwt', ref: null }, tables: 3 }),
        );
        expect(r.targetPlatform).toBe('web');
        expect(r.needsData).toBe(true);
        expect(r.targetScaffold).toBe('web-db');
    });

    it('fullstack web source → mobile target ignores DB for scaffold (mobile has no DB)', () => {
        const r = detectConversionRouting(
            makeAnalysis({ project_type: 'fullstack', frameworks: ['nextjs', 'express'], database: 'postgresql', routes: 5 }),
        );
        expect(r.targetPlatform).toBe('mobile');
        expect(r.targetScaffold).toBe('mobile');
        expect(r.needsData).toBe(false);
    });

    it('backend-only source is flagged sourceHasNoUi', () => {
        const r = detectConversionRouting(makeAnalysis({ project_type: 'backend', frameworks: ['fastapi'], routes: 8 }));
        expect(r.sourcePlatform).toBe('web');
        expect(r.sourceHasNoUi).toBe(true);
    });

    it('lowers confidence for an unknown project type', () => {
        const r = detectConversionRouting(makeAnalysis({ project_type: 'unknown', frameworks: [], confidence: 0.3 }));
        expect(r.confidence).toBeLessThan(0.3);
    });
});
