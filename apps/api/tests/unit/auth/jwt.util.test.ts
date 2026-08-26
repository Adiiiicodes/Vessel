// Unit tests for JWT utilities
// Covers: signing, verification, token type enforcement, tampering rejection.
// Uses a real RSA key pair generated in vi.hoisted so it's available in the mock factory.

import { vi, describe, it, expect } from 'vitest';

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
    jwt: {
      privateKey,
      publicKey,
      accessExpiryMs: 900_000,      // 15 min
      refreshExpiryMs: 604_800_000, // 7 days
      issuer: 'microdolphin-test',
    },
  };
});

vi.mock('../../../src/config/index.js', () => ({ config: testJwtConfig }));

import {
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  generateTokenPair,
} from '../../../src/services/auth/utils/jwt.util.js';
import { createUserId, createSessionId } from '@vessel/shared';

const USER_ID = createUserId('550e8400-e29b-41d4-a716-446655440000');
const SESSION_ID = createSessionId('660e8400-e29b-41d4-a716-446655440000');

// ── signAccessToken ────────────────────────────────────────────────────────────

describe('signAccessToken', () => {
  it('returns a token string and a jti', () => {
    const { token, jti } = signAccessToken(USER_ID);
    expect(typeof token).toBe('string');
    expect(token.split('.').length).toBe(3); // header.payload.signature
    expect(typeof jti).toBe('string');
    expect(jti).toMatch(/^[0-9a-f-]{36}$/i); // UUID v4
  });

  it('generates a unique jti on every call', () => {
    const { jti: a } = signAccessToken(USER_ID);
    const { jti: b } = signAccessToken(USER_ID);
    expect(a).not.toBe(b);
  });
});

// ── verifyAccessToken ──────────────────────────────────────────────────────────

describe('verifyAccessToken', () => {
  it('decodes a freshly-signed access token with the correct payload', async () => {
    const { token, jti } = signAccessToken(USER_ID);
    const payload = await verifyAccessToken(token);
    expect(payload.sub).toBe(USER_ID);
    expect(payload.type).toBe('access');
    expect(payload.jti).toBe(jti);
    expect(typeof payload.iat).toBe('number');
    expect(typeof payload.exp).toBe('number');
    expect(payload.exp).toBeGreaterThan(payload.iat);
  });

  it('rejects a refresh token used in place of an access token', async () => {
    const refreshToken = signRefreshToken(USER_ID, SESSION_ID);
    await expect(verifyAccessToken(refreshToken)).rejects.toThrow('Invalid token type');
  });

  it('rejects a tampered signature', async () => {
    const { token } = signAccessToken(USER_ID);
    const [h, p] = token.split('.');
    const tampered = `${h}.${p}.INVALIDSIGNATURE`;
    await expect(verifyAccessToken(tampered)).rejects.toThrow();
  });

  it('rejects a token with a tampered payload', async () => {
    const { token } = signAccessToken(USER_ID);
    const parts = token.split('.');
    // Modify payload to change type
    const fakePayload = Buffer.from(JSON.stringify({ type: 'refresh', sub: USER_ID })).toString('base64url');
    const tampered = `${parts[0]}.${fakePayload}.${parts[2]}`;
    await expect(verifyAccessToken(tampered)).rejects.toThrow();
  });

  it('rejects a completely invalid string', async () => {
    await expect(verifyAccessToken('not.a.jwt')).rejects.toThrow();
    await expect(verifyAccessToken('')).rejects.toThrow();
    await expect(verifyAccessToken('garbage')).rejects.toThrow();
  });
});

// ── signRefreshToken ───────────────────────────────────────────────────────────

describe('signRefreshToken', () => {
  it('returns a valid JWT string', () => {
    const token = signRefreshToken(USER_ID, SESSION_ID);
    expect(typeof token).toBe('string');
    expect(token.split('.').length).toBe(3);
  });

  it('embeds the sessionId as jti', async () => {
    const token = signRefreshToken(USER_ID, SESSION_ID);
    const payload = await verifyRefreshToken(token);
    expect(payload.jti).toBe(SESSION_ID);
  });
});

// ── verifyRefreshToken ─────────────────────────────────────────────────────────

describe('verifyRefreshToken', () => {
  it('decodes a freshly-signed refresh token with the correct payload', async () => {
    const token = signRefreshToken(USER_ID, SESSION_ID);
    const payload = await verifyRefreshToken(token);
    expect(payload.sub).toBe(USER_ID);
    expect(payload.type).toBe('refresh');
    expect(payload.jti).toBe(SESSION_ID);
  });

  it('rejects an access token used in place of a refresh token', async () => {
    const { token } = signAccessToken(USER_ID);
    await expect(verifyRefreshToken(token)).rejects.toThrow('Invalid token type');
  });

  it('rejects a tampered refresh token', async () => {
    const token = signRefreshToken(USER_ID, SESSION_ID);
    const [h, p] = token.split('.');
    const tampered = `${h}.${p}.BADSIG`;
    await expect(verifyRefreshToken(tampered)).rejects.toThrow();
  });
});

// ── generateTokenPair ──────────────────────────────────────────────────────────

describe('generateTokenPair', () => {
  it('returns accessToken, refreshToken, and expiresIn', () => {
    const pair = generateTokenPair(USER_ID, SESSION_ID);
    expect(typeof pair.accessToken).toBe('string');
    expect(typeof pair.refreshToken).toBe('string');
    expect(typeof pair.expiresIn).toBe('number');
    expect(pair.expiresIn).toBeGreaterThan(0);
  });

  it('expiresIn matches the access token TTL in seconds (900 = 15 min)', () => {
    const pair = generateTokenPair(USER_ID, SESSION_ID);
    expect(pair.expiresIn).toBe(900); // 900_000ms / 1000
  });

  it('access token is independently verifiable', async () => {
    const pair = generateTokenPair(USER_ID, SESSION_ID);
    const payload = await verifyAccessToken(pair.accessToken);
    expect(payload.sub).toBe(USER_ID);
  });

  it('refresh token is independently verifiable', async () => {
    const pair = generateTokenPair(USER_ID, SESSION_ID);
    const payload = await verifyRefreshToken(pair.refreshToken);
    expect(payload.sub).toBe(USER_ID);
    expect(payload.jti).toBe(SESSION_ID);
  });

  it('access token cannot be used as a refresh token', async () => {
    const pair = generateTokenPair(USER_ID, SESSION_ID);
    await expect(verifyRefreshToken(pair.accessToken)).rejects.toThrow('Invalid token type');
  });

  it('refresh token cannot be used as an access token', async () => {
    const pair = generateTokenPair(USER_ID, SESSION_ID);
    await expect(verifyAccessToken(pair.refreshToken)).rejects.toThrow('Invalid token type');
  });
});
