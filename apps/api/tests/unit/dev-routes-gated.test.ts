// The dev routes create real containers and are UNAUTHENTICATED (they are in
// PUBLIC_ROUTES). Exactly one thing keeps them out of production: the env gate
// in app.ts. That gate has no runtime surface to assert on — buildApp() in a
// test always runs with env 'test', so a test that boots the app can only ever
// observe the routes PRESENT, never prove they would be absent. So it is pinned
// where it is visible, the same way preview-chmod-exec-identity.test.ts pins the
// exec identity.
//
// Written as an ALLOW-list check on purpose. `env !== 'production'` would pass
// this file's intent but fails open for any environment added later
// (`staging`, `preview`, `demo`); the gate must name the environments where
// these routes are acceptable.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const APP_SOURCE = readFileSync(
  fileURLToPath(new URL('../../src/app.ts', import.meta.url)),
  'utf8',
);
const GUARD_SOURCE = readFileSync(
  fileURLToPath(new URL('../../src/plugins/route-guard.ts', import.meta.url)),
  'utf8',
);

/**
 * The gate's CONDITION, not the prose around it — the comment above the gate
 * necessarily talks about production, so matching on nearby text would read
 * documentation as code.
 */
function gateCondition(): string {
  const at = APP_SOURCE.indexOf('register(registerDevRoutes)');
  expect(at, 'app.ts should still register the dev routes').toBeGreaterThan(-1);
  const ifAt = APP_SOURCE.lastIndexOf('if (', at);
  expect(ifAt, 'the registration should sit inside an if').toBeGreaterThan(-1);
  return APP_SOURCE.slice(ifAt, APP_SOURCE.indexOf('{', ifAt));
}

describe('dev-only routes are gated out of production', () => {
  it('registers registerDevRoutes only inside an environment check', () => {
    expect(gateCondition()).toContain('config.server.env');
  });

  it('names the allowed environments rather than excluding production', () => {
    const cond = gateCondition();
    expect(cond).toContain("=== 'development'");
    expect(cond).toContain("=== 'test'");
    // A deny-list would let a future `staging` / `preview` / `demo` through.
    expect(cond).not.toContain("!== 'production'");
  });

  it('keeps the unauthenticated dev route on the explicit public list', () => {
    // Not a weakening: it documents that this route has no Bearer, in the one
    // place that answers "what is reachable without a token".
    expect(GUARD_SOURCE).toContain("'/dev/workspaces'");
  });
});
