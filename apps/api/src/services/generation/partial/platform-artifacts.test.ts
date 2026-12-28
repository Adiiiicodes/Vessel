// The delivery exclusion policy: platform bookkeeping out, the user's app in.
//
// The FIXTURES are the real thing — the 46 paths delivered on
// `microdolphin/mobile-app-movie-details-project-282f8990-2` (import run-2,
// generation 0ed4ed6f). Ten of them were ours. Both halves are asserted, because
// a filter that is too eager is a worse defect than the leak it fixes: dropping
// `metro.config.js` or `package-lock.json` ships a mobile app that cannot build.

import { describe, it, expect } from 'vitest';
import {
    PLATFORM_ARTIFACT_RULES,
    isPlatformArtifact,
    partitionPlatformArtifacts,
    platformArtifactRuleFor,
} from './platform-artifacts.js';

/** The ten platform files that actually reached the user's PR. */
const LEAKED = [
    'mobile-app/.vessel/questions.json',
    'mobile-app/.vessel-template',
    'mobile-app/.vessel-motion',
    'mobile-app/.dev-server.cmd',
    'mobile-app/.dev-server.sup.lock/pid',
    'mobile-app/.npmrc',
    'mobile-app/AGENTS.md',
    'frontend/.dev-server.cmd',
    'frontend/.dev-server.sup.lock/pid',
    'frontend/vite.config.microdolphin-allowed-hosts.mjs',
];

/** Files from the same PR that are the user's deliverable and MUST survive. */
const DELIVERABLE = [
    'mobile-app/.gitignore',
    'mobile-app/app.json',
    'mobile-app/app/(tabs)/index.tsx',
    'mobile-app/app/movie/[id].tsx',
    'mobile-app/babel.config.js',
    'mobile-app/components/movie-card.tsx',
    'mobile-app/index.js',
    'mobile-app/lib/api.ts',
    'mobile-app/metro.config.js',
    'mobile-app/package-lock.json',
    'mobile-app/package.json',
    'mobile-app/tsconfig.json',
];

describe('isPlatformArtifact', () => {
    it('drops every platform file that leaked into the run-2 PR', () => {
        for (const p of LEAKED) {
            expect(isPlatformArtifact(p), `expected ${p} to be dropped`).toBe(true);
        }
    });

    it('keeps every real app file from the same PR', () => {
        for (const p of DELIVERABLE) {
            expect(isPlatformArtifact(p), `expected ${p} to be delivered`).toBe(false);
        }
    });

    // The leak's mechanism: the export zip's `--exclude "AGENTS.md"` is
    // ROOT-ANCHORED, so nested copies survived it. Every rule here is
    // depth-agnostic on purpose — a dual run's paths are all `mobile-app/…`.
    it('matches at any depth, not just the repo root', () => {
        for (const p of ['AGENTS.md', 'server/AGENTS.md', 'a/b/c/AGENTS.md']) {
            expect(isPlatformArtifact(p)).toBe(true);
        }
        expect(isPlatformArtifact('.vessel-motion')).toBe(true);
        expect(isPlatformArtifact('website/packages/api/.vessel-motion')).toBe(true);
    });

    // The session store moved from `.opencode` to `.astra-engine` at the harness
    // swap; a rule naming only the old directory delivers the user's chat history.
    it('drops the agent store under its old and current names, and nothing that merely resembles them', () => {
        for (const p of ['.opencode/opencode.db', '.astra-engine/astra.db', 'mobile-app/.astra-engine/snapshots/1/a.ts', '.astra/plans/p.md']) {
            expect(isPlatformArtifact(p), `expected ${p} to be dropped`).toBe(true);
        }
        expect(platformArtifactRuleFor('.astra-engine/astra.db')).toBe('astra-engine-store');
        for (const p of ['src/.astra-engineering/notes.md', 'src/astra/index.ts', 'docs/.astra.md']) {
            expect(isPlatformArtifact(p), `expected ${p} to be delivered`).toBe(false);
        }
    });

    it('matches a path SEGMENT, never a substring of a filename', () => {
        // `.dev-server.sup.lock` is a directory, so its children match too...
        expect(isPlatformArtifact('frontend/.dev-server.sup.lock/pid')).toBe(true);
        // ...but a file whose name merely contains a rule's text is the user's.
        expect(isPlatformArtifact('src/my.dev-server.ts')).toBe(false);
        expect(isPlatformArtifact('docs/AGENTS.md.md')).toBe(false);
        expect(isPlatformArtifact('src/agents/AGENTS.mdx')).toBe(false);
        // A user directory that merely CONTAINS the marker word is not an artifact.
        expect(isPlatformArtifact('src/vessel/index.ts')).toBe(false);
        expect(isPlatformArtifact('lib/.vessel-motion.ts')).toBe(false);
    });

    it('keeps the build/tool configs a generated app genuinely needs', () => {
        for (const p of [
            'mobile-app/babel.config.js',
            'mobile-app/metro.config.js',
            'website/next.config.mjs',
            'website/postcss.config.mjs',
            'website/tailwind.config.js',
            'server/drizzle.config.ts',
            '.env.example',
        ]) {
            expect(isPlatformArtifact(p), `expected ${p} to be delivered`).toBe(false);
        }
    });

    it('names the rule that dropped a path, and nothing for a kept one', () => {
        expect(platformArtifactRuleFor('mobile-app/AGENTS.md')).toBe('agents-md');
        expect(platformArtifactRuleFor('mobile-app/.npmrc')).toBe('template-npmrc');
        expect(platformArtifactRuleFor('frontend/.dev-server.sup.lock/pid')).toBe(
            'dev-server-supervisor',
        );
        expect(platformArtifactRuleFor('mobile-app/lib/api.ts')).toBeNull();
    });

    it('every rule has a unique id (the log groups by it)', () => {
        const ids = PLATFORM_ARTIFACT_RULES.map((r) => r.id);
        expect(new Set(ids).size).toBe(ids.length);
    });
});

describe('partitionPlatformArtifacts', () => {
    it('splits the real run-2 change-set into 10 dropped / the rest kept', () => {
        const { kept, dropped, droppedByRule } = partitionPlatformArtifacts([
            ...LEAKED,
            ...DELIVERABLE,
        ]);
        expect(dropped.sort()).toEqual([...LEAKED].sort());
        expect(kept.sort()).toEqual([...DELIVERABLE].sort());
        // Two supervisors ran (the user's frontend and our mobile-app), each
        // leaving a .cmd and a lock dir.
        expect(droppedByRule['dev-server-supervisor']).toBe(4);
        expect(droppedByRule['agents-md']).toBe(1);
    });

    it('reports nothing when the change-set is clean', () => {
        const { kept, dropped, droppedByRule } = partitionPlatformArtifacts(DELIVERABLE);
        expect(dropped).toEqual([]);
        expect(kept.length).toBe(DELIVERABLE.length);
        expect(droppedByRule).toEqual({});
    });
});
