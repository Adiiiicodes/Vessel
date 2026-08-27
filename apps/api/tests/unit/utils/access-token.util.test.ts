// Unit tests for access-token VERIFICATION.
//
// The signing half of these tests went with `services/auth/utils/jwt.util.ts`
// in T059 — this process no longer mints tokens. So the tests mint their own,
// with `jsonwebtoken` and the test key pair, which is a better shape for what
// is left: the API's job is to verify tokens produced by a DIFFERENT process
// (the Go auth service), and a test that both signs and verifies with one
// helper cannot fail the way production would.
//
// Covers: a valid token, issuer pinning, algorithm pinning, token-type
// enforcement, tampering, and expiry.

import { vi, describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';

// vi.hoisted runs before vi.mock factories — generate test keys here
const testJwtConfig = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { generateKeyPairSync } = require('node:crypto') as typeof import('node:crypto');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    signingKey: privateKey,
    jwt: {
      publicKey,
      accessExpiryMs: 900_000, // 15 min
      issuer: 'microdolphin-test',
    },
  };
});

vi.mock('../../../src/config/index.js', () => ({ config: testJwtConfig }));

import { verifyAccessToken } from '../../../src/utils/access-token.util.js';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const SESSION_ID = '660e8400-e29b-41d4-a716-446655440000';

/** Stands in for `apps/auth/internal/token`.Signer — same key, same claims. */
function mint(
  payload: Record<string, unknown>,
  opts: jwt.SignOptions = {},
): string {
  return jwt.sign(payload, testJwtConfig.signingKey, {
    algorithm: 'RS256',
    expiresIn: 900,
    issuer: testJwtConfig.jwt.issuer,
    ...opts,
  });
}

const accessToken = (over: Record<string, unknown> = {}): string =>
  mint({ sub: USER_ID, jti: 'a-jti', type: 'access', ...over });

const refreshToken = (): string =>
  mint({ sub: USER_ID, jti: SESSION_ID, type: 'refresh' });

// ── the happy path ────────────────────────────────────────────────────────────

describe('verifyAccessToken', () => {
  it('decodes a token signed by the other service with the correct payload', async () => {
    const payload = await verifyAccessToken(accessToken());
    expect(payload.sub).toBe(USER_ID);
    expect(payload.type).toBe('access');
    expect(payload.jti).toBe('a-jti');
    expect(typeof payload.iat).toBe('number');
    expect(typeof payload.exp).toBe('number');
    expect(payload.exp).toBeGreaterThan(payload.iat);
  });

  // ── the three pins ─────────────────────────────────────────────────────────

  it('rejects a refresh token used in place of an access token', async () => {
    // Both are signed by the same key with the same issuer. The `type` claim is
    // the ONLY thing stopping a 168-hour refresh token being spent as an
    // access token.
    await expect(verifyAccessToken(refreshToken())).rejects.toThrow('Invalid token type');
  });

  it('rejects a token minted with a different issuer', async () => {
    // The Go service's compiled-in default issuer is `vessel`; this deployment
    // pins `microdolphin` and passes JWT_ISSUER to the auth container for that
    // reason. A verifier that did not check would accept tokens from any
    // service holding the key.
    const wrongIssuer = mint({ sub: USER_ID, jti: 'a-jti', type: 'access' }, { issuer: 'vessel' });
    await expect(verifyAccessToken(wrongIssuer)).rejects.toThrow();
  });

  it('rejects an HS256 token signed with the PUBLIC key as its secret', async () => {
    // The classic algorithm-confusion attack: the public key is public, so if
    // the verifier honoured the token's own `alg` header anyone could mint one.
    // `algorithms: ['RS256']` is what refuses it.
    const forged = jwt.sign(
      { sub: USER_ID, jti: 'a-jti', type: 'access' },
      testJwtConfig.jwt.publicKey,
      { algorithm: 'HS256', expiresIn: 900, issuer: testJwtConfig.jwt.issuer },
    );
    await expect(verifyAccessToken(forged)).rejects.toThrow();
  });

  // ── malformed and tampered input ───────────────────────────────────────────

  it('rejects a tampered signature', async () => {
    const [h, p] = accessToken().split('.');
    await expect(verifyAccessToken(`${h}.${p}.INVALIDSIGNATURE`)).rejects.toThrow();
  });

  it('rejects a token with a tampered payload', async () => {
    const parts = accessToken().split('.');
    const fakePayload = Buffer.from(
      JSON.stringify({ type: 'refresh', sub: USER_ID }),
    ).toString('base64url');
    await expect(verifyAccessToken(`${parts[0]}.${fakePayload}.${parts[2]}`)).rejects.toThrow();
  });

  it('rejects a well-signed token that carries no jti', async () => {
    // The jti names the token in the `revoked:{jti}` blocklist. A token without
    // one cannot be logged out, so it is refused rather than trusted.
    const noJti = jwt.sign({ sub: USER_ID, type: 'access' }, testJwtConfig.signingKey, {
      algorithm: 'RS256',
      expiresIn: 900,
      issuer: testJwtConfig.jwt.issuer,
    });
    await expect(verifyAccessToken(noJti)).rejects.toThrow('Malformed token payload');
  });

  it('rejects an expired token', async () => {
    const expired = mint({ sub: USER_ID, jti: 'a-jti', type: 'access' }, { expiresIn: -10 });
    await expect(verifyAccessToken(expired)).rejects.toThrow();
  });

  it('rejects a completely invalid string', async () => {
    await expect(verifyAccessToken('not.a.jwt')).rejects.toThrow();
    await expect(verifyAccessToken('')).rejects.toThrow();
    await expect(verifyAccessToken('garbage')).rejects.toThrow();
  });
});
