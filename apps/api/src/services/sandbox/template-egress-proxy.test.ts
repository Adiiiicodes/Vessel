// Templates that talk to Neon must route global `fetch` through the sandbox
// egress proxy. Node 20's built-in fetch (undici) ignores HTTP(S)_PROXY, and
// @neondatabase/serverless rides global fetch — so without an explicit
// setGlobalDispatcher(new EnvHttpProxyAgent()) every DB call in a generated app
// dies with UND_ERR_CONNECT_TIMEOUT and the UI shows sample data instead.
//
// The templates are STATIC files baked into the sandbox image (npm install per
// template at image build), so these are content assertions over the real
// template directory — not a live boot.

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as undici from 'undici';

const TEMPLATES_DIR = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'sandbox-base',
    'resources',
    'templates',
);

interface TemplatePackageJson {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
}

function readPackageJson(template: string): TemplatePackageJson {
    const raw = readFileSync(join(TEMPLATES_DIR, template, 'package.json'), 'utf-8');
    return JSON.parse(raw) as TemplatePackageJson;
}

function readTemplateFile(template: string, ...rel: string[]): string {
    return readFileSync(join(TEMPLATES_DIR, template, ...rel), 'utf-8');
}

/**
 * Templates carrying a Neon data layer — the ones that need the proxy.
 *
 * The three plain web templates joined this list when the admin content read
 * layer (`lib/content.ts`, staged into ANY admin-panel build by
 * `buildContentLayerStageCmd`) made them talk to Neon at request time. Adding
 * `@neondatabase/serverless` without the undici shim would have been the worst
 * possible half-fix: `lib/content.ts` compiles, every live-doc query dies with
 * UND_ERR_CONNECT_TIMEOUT, and `getContent()` falls back to baked copy — i.e. the
 * published edit still never appears, only now with a read path that looks right.
 */
const DB_TEMPLATES = [
    'web-crud-db',
    'web-blank',
    'web-experience',
    'web-dashboard',
    'mobile-backend',
];

/** The Next.js templates: same instrumentation contract, one assertion set. */
const NEXT_DB_TEMPLATES = ['web-crud-db', 'web-blank', 'web-experience', 'web-dashboard'];

describe('template egress-proxy support', () => {
    it('every template with a Neon data layer declares undici', () => {
        for (const template of DB_TEMPLATES) {
            const pkg = readPackageJson(template);
            const deps = pkg.dependencies ?? {};
            // Sanity: this list really is the set of DB templates.
            expect(deps['@neondatabase/serverless'], `${template} should have Neon`).toBeTruthy();
            expect(deps['undici'], `${template} must depend on undici`).toBeTruthy();
        }
    });

    it('pins an undici version that actually exports EnvHttpProxyAgent', () => {
        // EnvHttpProxyAgent landed in undici 6.10. Guard the pin against a
        // downgrade that would silently make the shim a no-op at runtime.
        for (const template of DB_TEMPLATES) {
            const pinned = readPackageJson(template).dependencies?.['undici'] ?? '';
            const [major, minor] = pinned.replace(/^[^\d]*/, '').split('.').map(Number);
            expect(major, `${template} undici major`).toBeGreaterThanOrEqual(6);
            if (major === 6) expect(minor, `${template} undici minor`).toBeGreaterThanOrEqual(10);
        }
        // And the export exists in the undici this repo resolves, so the API
        // name in the templates is not a typo.
        expect(typeof undici.EnvHttpProxyAgent).toBe('function');
        expect(typeof undici.setGlobalDispatcher).toBe('function');
    });

    it('does not add undici to templates that have no data layer', () => {
        // Expo has no server runtime and no admin content layer, so it stays out.
        for (const template of ['mobile-expo']) {
            const deps = readPackageJson(template).dependencies ?? {};
            expect(deps['@neondatabase/serverless'], `${template} has no DB layer`).toBeUndefined();
            expect(deps['undici'], `${template} needs no proxy shim`).toBeUndefined();
        }
    });

    // The admin panel is only reachable from a web build, and `lib/content.ts` is
    // copied into whichever web template was staged — so the driver and the shim
    // have to be present in ALL of them, not just the one that happens to ship a
    // Drizzle schema. Pinned per template so a future template cannot be added
    // without them.
    it('every Next.js template can reach Neon for the admin content read layer', () => {
        for (const template of NEXT_DB_TEMPLATES) {
            const deps = readPackageJson(template).dependencies ?? {};
            expect(deps['@neondatabase/serverless'], `${template} needs the Neon driver`).toBe(
                '0.10.4',
            );
            expect(deps['undici'], `${template} needs the proxy shim`).toBe('6.25.0');
        }
    });

    describe.each(NEXT_DB_TEMPLATES)('%s (Next.js)', (TPL) => {
        it('ships an instrumentation hook that installs the proxy dispatcher', () => {
            expect(existsSync(join(TEMPLATES_DIR, TPL, 'instrumentation.ts'))).toBe(true);
            const src = readTemplateFile(TPL, 'instrumentation.ts');
            expect(src).toMatch(/export async function register\(\)/);
            expect(src).toContain('setGlobalDispatcher');
            expect(src).toContain('EnvHttpProxyAgent');
            // Node-runtime only: undici is not available on the edge runtime.
            expect(src).toContain("process.env.NEXT_RUNTIME !== 'nodejs'");
            // Reads both cases of the proxy env vars the launcher sets.
            expect(src).toContain('HTTPS_PROXY');
            expect(src).toContain('https_proxy');
        });

        it('keeps undici out of the webpack bundle', () => {
            // Regression: a plain `await import('undici')` makes webpack inline
            // undici and `next build` dies with UnhandledSchemeError on its
            // `node:dns` / `node:diagnostics_channel` imports. The webpackIgnore
            // hint (plus the indirect specifier) emits a real runtime import.
            const src = readTemplateFile(TPL, 'instrumentation.ts');
            expect(src).toContain('webpackIgnore: true');
            // A literal `await import('undici')` is what webpack inlines. (The
            // `typeof import('undici')` type annotation is erased — fine.)
            expect(src).not.toMatch(/await\s+import\(\s*['"]undici['"]/);
        });

        it('no-ops when no proxy env is set, so local dev is unaffected', () => {
            const src = readTemplateFile(TPL, 'instrumentation.ts');
            // The dispatcher install must sit behind an early return on `!proxy`.
            const guardIdx = src.indexOf('if (!proxy) return;');
            expect(guardIdx).toBeGreaterThan(-1);
            expect(src.indexOf('setGlobalDispatcher(')).toBeGreaterThan(guardIdx);
        });

        it('enables instrumentationHook, which Next 14 requires', () => {
            const pkg = readPackageJson(TPL);
            // If this template ever moves to Next >= 15 the flag becomes the
            // default and this assertion can be relaxed.
            expect(pkg.dependencies?.['next']).toMatch(/^14\./);
            const config = readTemplateFile(TPL, 'next.config.mjs');
            expect(config).toMatch(/instrumentationHook:\s*true/);
        });

        it('documents undici and the instrumentation file in AGENTS.md', () => {
            const agents = readTemplateFile('web-crud-db', 'AGENTS.md');
            expect(agents).toContain('`undici`');
            expect(agents).toContain('instrumentation.ts');
        });
    });

    describe('mobile-backend (Fastify)', () => {
        it('installs the proxy dispatcher from its entry point', () => {
            const proxy = readTemplateFile('mobile-backend', 'src', 'lib', 'proxy.ts');
            expect(proxy).toContain("from 'undici'");
            expect(proxy).toContain('setGlobalDispatcher');
            expect(proxy).toContain('EnvHttpProxyAgent');
            expect(proxy).toContain('export function installProxyDispatcher');
            // No-op without proxy env — local dev unaffected.
            const guardIdx = proxy.indexOf('if (!proxy) return;');
            expect(guardIdx).toBeGreaterThan(-1);
            expect(proxy.indexOf('setGlobalDispatcher(')).toBeGreaterThan(guardIdx);

            const entry = readTemplateFile('mobile-backend', 'src', 'index.ts');
            expect(entry).toContain("import { installProxyDispatcher } from './lib/proxy'");
            // Must run before the server (and therefore any Neon query) starts.
            expect(entry.indexOf('installProxyDispatcher();')).toBeGreaterThan(-1);
            expect(entry.indexOf('installProxyDispatcher();')).toBeLessThan(entry.indexOf('async function main'));
        });

        it('documents undici and the proxy module in AGENTS.md', () => {
            const agents = readTemplateFile('mobile-backend', 'AGENTS.md');
            expect(agents).toContain('`undici`');
            expect(agents).toContain('src/lib/proxy.ts');
        });
    });
});
