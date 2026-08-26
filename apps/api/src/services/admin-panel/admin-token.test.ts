// Scoped admin tokens — the security properties, not the happy path.
//
// The risk this file exists for is AUDIENCE CONFUSION: a token minted for one
// purpose being accepted for another. Every direction is asserted, including the
// one that lives outside this module (the platform's own verifyAccessToken must
// refuse an admin token).

import { describe, it, expect, vi } from 'vitest';

const keys = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-unsafe-assignment
  const { generateKeyPairSync } = require('node:crypto') as typeof import('node:crypto');
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
});

vi.mock('../../config/index.js', () => ({
  config: {
    jwt: {
      privateKey: keys.privateKey,
      publicKey: keys.publicKey,
      issuer: 'microdolphin-test',
      accessExpiryMs: 900_000,
      refreshExpiryMs: 604_800_000,
    },
    adminPanel: { enabled: true, runtimeKey: '', runtimeUrl: '', handoffTtlS: 60, sessionTtlS: 28800 },
  },
}));

import { verifyAccessToken } from '../auth/utils/jwt.util.js';
import {
  adminScope,
  projectIdFromScope,
  signAdminHandoffToken,
  signAdminSessionToken,
  verifyAdminToken,
} from './admin-token.js';

const USER = 'user-1';
const PROJECT = 'proj-1';

describe('admin tokens', () => {
  it('round-trips a session token for its own project', async () => {
    const minted = signAdminSessionToken(USER, PROJECT, 'pro');
    const payload = await verifyAdminToken(minted.token, 'admin', PROJECT);
    expect(payload.sub).toBe(USER);
    expect(payload.scope).toBe(adminScope(PROJECT));
    expect(payload.tier).toBe('pro');
    expect(new Date(minted.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('rejects a token scoped to a different project', async () => {
    const minted = signAdminSessionToken(USER, PROJECT, 'pro');
    await expect(verifyAdminToken(minted.token, 'admin', 'proj-2')).rejects.toThrow(
      /different project/,
    );
  });

  it('refuses a handoff token where a session token is required, and vice versa', async () => {
    const handoff = signAdminHandoffToken(USER, PROJECT);
    const session = signAdminSessionToken(USER, PROJECT, 'pro');
    await expect(verifyAdminToken(handoff.token, 'admin', PROJECT)).rejects.toThrow();
    await expect(verifyAdminToken(session.token, 'admin-handoff', PROJECT)).rejects.toThrow();
  });

  it('refuses an expired token', async () => {
    const expired = signAdminSessionToken(USER, PROJECT, 'pro', -10);
    await expect(verifyAdminToken(expired.token, 'admin', PROJECT)).rejects.toThrow();
  });

  it('is refused by the PLATFORM verifier — an admin token is not an access token', async () => {
    const session = signAdminSessionToken(USER, PROJECT, 'pro');
    const handoff = signAdminHandoffToken(USER, PROJECT);
    await expect(verifyAccessToken(session.token)).rejects.toThrow();
    await expect(verifyAccessToken(handoff.token)).rejects.toThrow();
  });

  it('mints a fresh jti per token, so a handoff can be burned exactly once', () => {
    const a = signAdminHandoffToken(USER, PROJECT);
    const b = signAdminHandoffToken(USER, PROJECT);
    expect(a.jti).not.toBe(b.jti);
  });

  it('parses the project out of a scope', () => {
    expect(projectIdFromScope(adminScope(PROJECT))).toBe(PROJECT);
    expect(projectIdFromScope('something-else')).toBeNull();
  });
});
