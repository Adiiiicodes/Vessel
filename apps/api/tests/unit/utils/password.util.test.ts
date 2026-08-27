// Unit tests for password utilities
// hashPassword/verifyPassword are security primitives — any regression is a critical vulnerability.
//
// Moved from tests/unit/auth/ in T059 with the file they cover. The
// generateSecureToken block went with the refresh- and reset-token minting that
// used it, which is now the Go service's.

import { describe, it, expect } from 'vitest';
import { hashPassword, verifyPassword } from '../../../src/utils/password.util.js';

// ── hashPassword ───────────────────────────────────────────────────────────────

describe('hashPassword', () => {
  it('returns a bcrypt hash starting with $2b$12$', async () => {
    const hash = await hashPassword('mysecretpassword');
    expect(hash).toMatch(/^\$2b\$12\$/);
  });

  // The cost is pinned because apps/auth writes the SAME users.password_hash
  // column at cost 12. bcrypt encodes its cost in the hash, so old hashes keep
  // verifying — but two writers disagreeing about the cost of NEW hashes is a
  // divergence nothing would report.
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

  // The interop fact the Go service had to be written around: bcrypt reads at
  // most 72 bytes and node.bcrypt.js truncates there SILENTLY, so two passwords
  // sharing a 72-byte prefix are one password. apps/auth truncates explicitly to
  // reproduce this; if node ever stopped truncating, this test fails and the two
  // services would have started disagreeing about who can log in.
  it('ignores everything past 72 bytes, which is what apps/auth mirrors', async () => {
    const hash = await hashPassword('a'.repeat(72));
    expect(await verifyPassword('a'.repeat(72) + 'DIFFERENT-TAIL', hash)).toBe(true);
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
