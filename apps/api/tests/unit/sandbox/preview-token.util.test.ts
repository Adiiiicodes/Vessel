import { describe, it, expect, vi } from 'vitest';
import { signPreviewToken, verifyPreviewToken } from '../../../src/utils/preview-token.util.js';

// ── Fixtures ───────────────────────────────────────────────────────────────────

const SECRET = 'test-preview-secret-32-bytes-abc!';
const PROJECT_ID = 'proj-abc-123';
const USER_ID = 'user-xyz-456';

function futureExpiry(offsetMs = 60_000): number {
  return Date.now() + offsetMs;
}

// ── signPreviewToken ───────────────────────────────────────────────────────────

describe('signPreviewToken', () => {
  it('returns exactly two base64url segments separated by a dot', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    const parts = token.split('.');
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(parts[1]).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('encodes "{projectId}.{userId}.{expiresAt}" as the first segment', () => {
    const expiresAt = futureExpiry();
    const token = signPreviewToken(PROJECT_ID, USER_ID, expiresAt, SECRET);
    const payloadDecoded = Buffer.from(token.split('.')[0]!, 'base64url').toString();
    expect(payloadDecoded).toBe(`${PROJECT_ID}.${USER_ID}.${expiresAt}`);
  });

  it('produces different tokens for different secrets', () => {
    const expiresAt = futureExpiry();
    const t1 = signPreviewToken(PROJECT_ID, USER_ID, expiresAt, 'secret-A');
    const t2 = signPreviewToken(PROJECT_ID, USER_ID, expiresAt, 'secret-B');
    expect(t1).not.toBe(t2);
  });

  it('produces different tokens for different projectIds', () => {
    const expiresAt = futureExpiry();
    const t1 = signPreviewToken('proj-A', USER_ID, expiresAt, SECRET);
    const t2 = signPreviewToken('proj-B', USER_ID, expiresAt, SECRET);
    expect(t1).not.toBe(t2);
  });

  it('produces different tokens for different userIds', () => {
    const expiresAt = futureExpiry();
    const t1 = signPreviewToken(PROJECT_ID, 'user-A', expiresAt, SECRET);
    const t2 = signPreviewToken(PROJECT_ID, 'user-B', expiresAt, SECRET);
    expect(t1).not.toBe(t2);
  });

  it('produces different tokens for different expiry timestamps', () => {
    const t1 = signPreviewToken(PROJECT_ID, USER_ID, Date.now() + 1000, SECRET);
    const t2 = signPreviewToken(PROJECT_ID, USER_ID, Date.now() + 9999, SECRET);
    expect(t1).not.toBe(t2);
  });
});

// ── verifyPreviewToken — valid tokens ──────────────────────────────────────────

describe('verifyPreviewToken — valid tokens', () => {
  it('returns { valid: true, userId } for a correctly signed non-expired token', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    const result = verifyPreviewToken(token, PROJECT_ID, SECRET);
    expect(result).toEqual({ valid: true, userId: USER_ID });
  });

  it('round-trips userId exactly through sign → verify', () => {
    const uid = 'uuid-with-dashes-and-special_chars-123';
    const token = signPreviewToken(PROJECT_ID, uid, futureExpiry(), SECRET);
    const result = verifyPreviewToken(token, PROJECT_ID, SECRET);
    expect(result.userId).toBe(uid);
  });

  it('accepts a token that expires exactly 1ms from now', () => {
    // Freeze the clock so the 1ms boundary isn't racey: without fake timers,
    // ≥1ms can elapse between sign() reading Date.now() and verify() reading
    // it again, which would push us past expiry and reject a valid token.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const token = signPreviewToken(PROJECT_ID, USER_ID, Date.now() + 1, SECRET);
      expect(verifyPreviewToken(token, PROJECT_ID, SECRET).valid).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── verifyPreviewToken — rejection cases ───────────────────────────────────────

describe('verifyPreviewToken — rejects invalid inputs', () => {
  it('returns { valid: false } for an empty string', () => {
    expect(verifyPreviewToken('', PROJECT_ID, SECRET)).toEqual({ valid: false });
  });

  it('returns { valid: false } for a token with no dot', () => {
    expect(verifyPreviewToken('nodotanywhere', PROJECT_ID, SECRET)).toEqual({ valid: false });
  });

  it('returns { valid: false } for completely garbage input', () => {
    expect(verifyPreviewToken('!!!@@@###$$$', PROJECT_ID, SECRET)).toEqual({ valid: false });
  });

  it('returns { valid: false } when payload decodes to 2 segments instead of 3', () => {
    const shortPayload = Buffer.from('proj.user').toString('base64url');
    expect(verifyPreviewToken(`${shortPayload}.anysig`, PROJECT_ID, SECRET)).toEqual({ valid: false });
  });

  it('returns { valid: false } when payload decodes to 4+ segments', () => {
    const longPayload = Buffer.from('a.b.c.d').toString('base64url');
    expect(verifyPreviewToken(`${longPayload}.anysig`, PROJECT_ID, SECRET)).toEqual({ valid: false });
  });
});

// ── verifyPreviewToken — security enforcement ──────────────────────────────────

describe('verifyPreviewToken — security enforcement', () => {
  it('rejects when projectId in token does not match the expected projectId', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    const result = verifyPreviewToken(token, 'proj-DIFFERENT', SECRET);
    expect(result.valid).toBe(false);
    expect(result.userId).toBeUndefined();
  });

  it('rejects a token signed for project A when verifying for project B', () => {
    const tokenA = signPreviewToken('proj-A', USER_ID, futureExpiry(), SECRET);
    expect(verifyPreviewToken(tokenA, 'proj-B', SECRET).valid).toBe(false);
  });

  it('rejects an expired token (expiresAt = 1ms in the past)', () => {
    const expiredToken = signPreviewToken(PROJECT_ID, USER_ID, Date.now() - 1, SECRET);
    expect(verifyPreviewToken(expiredToken, PROJECT_ID, SECRET).valid).toBe(false);
  });

  it('rejects when signed with a different secret', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    expect(verifyPreviewToken(token, PROJECT_ID, 'wrong-secret').valid).toBe(false);
  });

  it('rejects when the signature segment is tampered', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    const dotIdx = token.lastIndexOf('.');
    const payload = token.slice(0, dotIdx + 1);
    // Replace signature with same-length string of different bytes
    const fakeSig = Buffer.alloc(32, 0xaa).toString('base64url');
    expect(verifyPreviewToken(`${payload}${fakeSig}`, PROJECT_ID, SECRET).valid).toBe(false);
  });

  it('rejects when the payload is tampered (extends expiry) even if signature is kept', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    const dotIdx = token.lastIndexOf('.');
    const sig = token.slice(dotIdx + 1);
    // Forge a payload with a far-future expiry
    const forgedPayload = Buffer.from(`${PROJECT_ID}.${USER_ID}.${Date.now() + 999_999_999}`).toString('base64url');
    expect(verifyPreviewToken(`${forgedPayload}.${sig}`, PROJECT_ID, SECRET).valid).toBe(false);
  });

  it('rejects when signature is too short (length check before timingSafeEqual)', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    const dotIdx = token.lastIndexOf('.');
    const payloadPart = token.slice(0, dotIdx + 1);
    const oneByteB64 = Buffer.from([0xab]).toString('base64url');
    expect(verifyPreviewToken(`${payloadPart}${oneByteB64}`, PROJECT_ID, SECRET).valid).toBe(false);
  });

  it('rejects when signature is too long (length check before timingSafeEqual)', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    const dotIdx = token.lastIndexOf('.');
    const payloadPart = token.slice(0, dotIdx + 1);
    const longSig = Buffer.alloc(64, 0xbb).toString('base64url');
    expect(verifyPreviewToken(`${payloadPart}${longSig}`, PROJECT_ID, SECRET).valid).toBe(false);
  });

  it('does not leak userId when projectId mismatch', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    const result = verifyPreviewToken(token, 'proj-WRONG', SECRET);
    expect(result.userId).toBeUndefined();
  });

  it('does not leak userId when token is expired', () => {
    const expiredToken = signPreviewToken(PROJECT_ID, USER_ID, Date.now() - 100, SECRET);
    const result = verifyPreviewToken(expiredToken, PROJECT_ID, SECRET);
    expect(result.userId).toBeUndefined();
  });

  it('does not leak userId on signature mismatch', () => {
    const token = signPreviewToken(PROJECT_ID, USER_ID, futureExpiry(), SECRET);
    const result = verifyPreviewToken(token, PROJECT_ID, 'wrong-secret');
    expect(result.userId).toBeUndefined();
  });
});
