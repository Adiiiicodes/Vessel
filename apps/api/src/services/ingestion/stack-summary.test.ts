// stack-summary tests — human-readable stack description + persistence heuristic.

import { describe, it, expect } from 'vitest';
import type { AnalysisResult, AuthInfo, ProjectType } from './types.js';
import { describeStack, looksDataDriven } from './stack-summary.js';

function makeAnalysis(o: {
    project_type?: ProjectType;
    frameworks?: string[];
    languages?: string[];
    styling?: string | null;
    database?: string | null;
    auth?: AuthInfo | null;
    tables?: number;
}): AnalysisResult {
    return {
        stack: {
            languages: o.languages ?? ['typescript'],
            frameworks: o.frameworks ?? [],
            package_manager: 'npm',
            database: o.database ?? null,
            styling: o.styling ?? null,
            deploy_target: null,
            confidence: 0.8,
        },
        project_type: o.project_type ?? 'unknown',
        workspaces: [],
        present: {
            routes: [],
            client_calls: [],
            db_schema: Array.from({ length: o.tables ?? 0 }, (_, i) => ({ table: `t${i}`, columns: [] })),
            auth: o.auth ?? null,
            modules: [],
        },
        missing: [],
        runtime: { ran: false, services_started: [], health: [] },
    };
}

describe('describeStack', () => {
    it('labels a Next.js + Tailwind + Postgres app', () => {
        const s = describeStack(makeAnalysis({ frameworks: ['nextjs', 'react'], styling: 'tailwind', database: 'postgresql' }));
        expect(s).toContain('Next.js');
        expect(s).toContain('Tailwind CSS');
        expect(s).toContain('PostgreSQL');
        expect(s).toContain('TypeScript');
    });

    it('labels an Expo app', () => {
        expect(describeStack(makeAnalysis({ frameworks: ['expo', 'react-native'], project_type: 'mobile' }))).toContain(
            'Expo (React Native)',
        );
    });

    it('falls back gracefully when nothing framework-level is detected', () => {
        const s = describeStack(makeAnalysis({ frameworks: [], languages: ['python'], project_type: 'backend' }));
        expect(s).toMatch(/python/i);
        expect(s).toContain('backend');
    });
});

describe('looksDataDriven', () => {
    it('is true with a database', () => {
        expect(looksDataDriven(makeAnalysis({ database: 'postgresql' }))).toBe(true);
    });
    it('is true with a detected schema or auth', () => {
        expect(looksDataDriven(makeAnalysis({ tables: 2 }))).toBe(true);
        expect(looksDataDriven(makeAnalysis({ auth: { scheme: 'jwt', ref: null } }))).toBe(true);
    });
    it('is false for a plain static frontend', () => {
        expect(looksDataDriven(makeAnalysis({ frameworks: ['react'], styling: 'tailwind' }))).toBe(false);
    });
});
