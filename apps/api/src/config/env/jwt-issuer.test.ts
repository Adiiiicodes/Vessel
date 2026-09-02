// The issuer is one value shared by three processes, and nothing enforces that
// at runtime.
//
// apps/auth SIGNS the issuer claim; this API and apps/hub both PIN it when they
// verify. A disagreement fails nowhere near where it is caused: the stack boots,
// sign-in returns a token, and then every authenticated request is 401 (and
// every socket a 4401 close) — which reads as an authorization bug and is
// actually two defaults that do not match. T117 hit exactly this on a fresh
// clone and decoded the token to see it: `iss=microdolphin type=access
// ttl_seconds=3600`, against an API pinning `microdolphin`... only because the
// deployment carried a hand-written repo-root `.env`. Without that file the
// three disagreed out of the box.
//
// So the defaults are asserted here, and asserted AGAINST THE GO SOURCE rather
// than against a second copy of the string: a test that hard-codes `vessel`
// twice would stay green through a change to either side alone.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { authEnvSchema } from './auth.js';
import { REPO_ROOT } from '../../test-helpers/paths.js';

/** `JWTIssuer string \`env:"JWT_ISSUER" default:"vessel"\`` → `vessel`. */
function goIssuerDefault(rel: string): string {
  const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
  const m = src.match(/JWTIssuer\s+string\s+`[^`]*env:"JWT_ISSUER"[^`]*default:"([^"]*)"/);
  if (!m?.[1]) throw new Error(`no JWT_ISSUER struct tag in ${rel}`);
  return m[1];
}

const GO_SERVICES = [
  'apps/auth/internal/config/config.go',
  'apps/hub/internal/config/config.go',
];

describe('JWT_ISSUER', () => {
  it('defaults to vessel', () => {
    expect(authEnvSchema.JWT_ISSUER.default).toBe('vessel');
  });

  it('is not the old microdolphin any more', () => {
    expect(authEnvSchema.JWT_ISSUER.default).not.toBe('microdolphin');
  });

  it.each(GO_SERVICES)('agrees with the compiled-in default in %s', (rel) => {
    expect(goIssuerDefault(rel)).toBe(authEnvSchema.JWT_ISSUER.default);
  });

  it('means a fresh clone needs no .env to make the three agree', () => {
    const defaults = new Set([
      authEnvSchema.JWT_ISSUER.default,
      ...GO_SERVICES.map(goIssuerDefault),
    ]);
    expect(defaults.size).toBe(1);
  });
});
