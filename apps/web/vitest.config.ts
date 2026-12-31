/**
 * Test runner for @vessel/web.
 *
 * jsdom, because every one of these suites is about behaviour that only exists
 * in a browser: localStorage and `document.cookie` for the session, a
 * WebSocket for the wire, a mounted React tree for the editor and terminal.
 *
 * `@/` is resolved here as well as in tsconfig — Vite does not read the
 * compiler's `paths`, and a test that cannot import `@/lib/api-client` fails in
 * a way that looks like a missing file rather than a missing alias.
 */
import { defineConfig } from 'vitest/config';

// `import.meta.url` rather than `__dirname`: Vite shims it in both the ESM and
// the CJS form it bundles this file into, and `node:url` is not a dependency
// of this package.
const srcDir = new URL('./src', import.meta.url).pathname;

export default defineConfig({
  resolve: {
    alias: { '@': srcDir },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // Every suite stubs a global (fetch, WebSocket) or spies on a module.
    // Leaking one into the next suite is how a green run stops meaning
    // anything, and both are opt-in per file otherwise.
    restoreMocks: true,
    unstubGlobals: true,
  },
});
