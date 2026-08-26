// Unit tests for password utilities
// hashPassword/verifyPassword are security primitives — any regression is a critical vulnerability.

import { describe, it, expect } from 'vitest';
import {
  hashPassword,
  verifyPassword,
  generateSecureToken,
} from '../../../src/services/auth/utils/password.util.js';

// ── hashPassword ───────────────────────────────────────────────────────────────

describe('hashPassword', () => {
  it('returns a bcrypt hash starting with $2b$12$', async () => {
    const hash = await hashPassword('mysecretpassword');
    expect(hash).toMatch(/^\$2b\$12\$/);
  });

  it('produces a hash of expected length (~60 chars)', async () => {
    const hash = await hashPassword('password');
    expect(hash.length).toBeGreaterThanOrEqual(59);
    expect(hash.length).toBeLessThanOrEqual(61);
  });

  it('produces different hashes for the same password (unique salts)', async () => {
    const [h1, h2] = await Promise.all([
      hashPassword('samepassword'),
      hashPassword('samepassword'),
    ]);
    expect(h1).not.toBe(h2);
  });

  it('handles passwords with special characters', async () => {
    const hash = await hashPassword('P@$$w0rd!#%^&*()');
    expect(hash).toMatch(/^\$2b\$12\$/);
  });

  it('handles the maximum password length (128 chars)', async () => {
    const hash = await hashPassword('a'.repeat(128));
    expect(typeof hash).toBe('string');
    expect(hash.length).toBeGreaterThan(20);
  });
}, 30_000); // bcrypt is slow by design — allow 30s per suite

// ── verifyPassword ─────────────────────────────────────────────────────────────

describe('verifyPassword', () => {
  it('returns true when password matches the hash', async () => {
    const hash = await hashPassword('correct-password');
    expect(await verifyPassword('correct-password', hash)).toBe(true);
  });

  it('returns false for an incorrect password', async () => {
    const hash = await hashPassword('correct-password');
    expect(await verifyPassword('wrong-password', hash)).toBe(false);
  });

  it('returns false for an empty string against a real hash', async () => {
    const hash = await hashPassword('actual-password');
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('returns false for a partial match (prefix)', async () => {
    const hash = await hashPassword('longpassword');
    expect(await verifyPassword('long', hash)).toBe(false);
  });

  it('is case-sensitive', async () => {
    const hash = await hashPassword('Password');
    expect(await verifyPassword('password', hash)).toBe(false);
    expect(await verifyPassword('PASSWORD', hash)).toBe(false);
    expect(await verifyPassword('Password', hash)).toBe(true);
  });
}, 30_000);

// ── generateSecureToken ────────────────────────────────────────────────────────

describe('generateSecureToken', () => {
  it('returns a non-empty string', () => {
    expect(generateSecureToken().length).toBeGreaterThan(0);
  });

  it('uses base64url encoding — no +, /, or = characters', () => {
    for (let i = 0; i < 20; i++) {
      expect(generateSecureToken(32)).not.toMatch(/[+/=]/);
    }
  });

  it('generates unique tokens on every call', () => {
    const tokens = new Set(Array.from({ length: 20 }, () => generateSecureToken()));
    expect(tokens.size).toBe(20);
  });

  it('respects the byte parameter — more bytes = longer token', () => {
    const short = generateSecureToken(8);
    const medium = generateSecureToken(32);
    const long = generateSecureToken(64);
    expect(long.length).toBeGreaterThan(medium.length);
    expect(medium.length).toBeGreaterThan(short.length);
  });

  it('default (32 bytes) produces a token of expected length', () => {
    // 32 bytes in base64url ≈ 43 characters
    const token = generateSecureToken(32);
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(token.length).toBeLessThanOrEqual(46);
  });
});
