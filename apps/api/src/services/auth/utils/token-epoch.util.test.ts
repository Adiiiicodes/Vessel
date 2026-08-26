// Regression tests for the per-user access-token revocation epoch.
//
// Wave-2 security audit, HIGH: a stolen access token survived both a password
// reset and an in-app password change. `sessions` rows only back REFRESH
// tokens; access tokens are stateless and live for JWT_ACCESS_EXPIRY (7d by
// default), and the only revocation primitive was a per-`jti` blocklist that
// can kill exactly one token — the one on the request doing the logging out.
//
// These tests pin the epoch semantics. The subtle one is `iat` granularity:
// JWT `iat` is whole SECONDS, so a token minted in the same second as the epoch
// write compares EQUAL and must remain valid — otherwise the replacement token
// issued right after a password change would kill itself.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isTokenIssuedBeforeEpoch, userEpochKey, revokeUserTokensIssuedBefore } from './token-epoch.util.js';

describe('userEpochKey', () => {
  it('namespaces under revoked:user: so it cannot collide with the per-jti blocklist', () => {
    // The jti blocklist uses `revoked:<jti>`. If the epoch key were `revoked:<userId>`
    // a userId equal to some jti would cross-invalidate. Keep the prefixes distinct.
    expect(userEpochKey('user-123')).toBe('revoked:user:user-123');
    expect(userEpochKey('user-123')).not.toBe('revoked:user-123');
  });
});

describe('isTokenIssuedBeforeEpoch', () => {
  const epochMs = 1_700_000_000_000; // whole second boundary
  const epochSeconds = epochMs / 1000;

  it('revokes a token issued strictly before the epoch', () => {
    expect(isTokenIssuedBeforeEpoch(epochSeconds - 1, String(epochMs))).toBe(true);
  });

  it('does NOT revoke a token issued in the same second as the epoch', () => {
    // Critical: the token minted immediately after a password change must survive.
    expect(isTokenIssuedBeforeEpoch(epochSeconds, String(epochMs))).toBe(false);
  });

  it('does NOT revoke a token issued after the epoch', () => {
    expect(isTokenIssuedBeforeEpoch(epochSeconds + 1, String(epochMs))).toBe(false);
  });

  it('tolerates a sub-second epoch without revoking same-second tokens', () => {
    // Epoch at .999 of a second still floors to the same second.
    expect(isTokenIssuedBeforeEpoch(epochSeconds, String(epochMs + 999))).toBe(false);
    expect(isTokenIssuedBeforeEpoch(epochSeconds - 1, String(epochMs + 999))).toBe(true);
  });

  // Fail-OPEN cases. This is a revocation check layered on top of an already
  // verified signature — a missing or corrupt epoch must not lock every user out.
  it('allows the token when no epoch is stored', () => {
    expect(isTokenIssuedBeforeEpoch(epochSeconds, null)).toBe(false);
  });

  it('allows the token when the epoch is unparseable', () => {
    expect(isTokenIssuedBeforeEpoch(epochSeconds, 'not-a-number')).toBe(false);
  });

  it('allows the token when iat is absent', () => {
    expect(isTokenIssuedBeforeEpoch(undefined, String(epochMs))).toBe(false);
  });
});

describe('revokeUserTokensIssuedBefore', () => {
  // Typed so `setex.mock.calls[n]` destructures to real types rather than `any`
  // — the assertions below index into the recorded args.
  const setex = vi.fn<[key: string, ttlSeconds: number, value: string], Promise<'OK'>>();
  const redis = { setex } as unknown as Parameters<typeof revokeUserTokensIssuedBefore>[0];

  // Braced so the hook returns void: `mockReset()` returns the mock itself, and
  // a returned value is read as a cleanup callback.
  beforeEach(() => {
    setex.mockReset();
  });

  const ACCESS_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // matches the 7d default

  it('writes the epoch under the user key with a positive TTL', async () => {
    await revokeUserTokensIssuedBefore(redis, 'user-9', ACCESS_EXPIRY_MS, 1_700_000_000_000);

    expect(setex).toHaveBeenCalledTimes(1);
    const [key, ttl, value] = setex.mock.calls[0]!;
    expect(key).toBe('revoked:user:user-9');
    expect(value).toBe('1700000000000');
    // TTL is the access-token lifetime, so the key self-expires once no token
    // older than the epoch can still be valid. Must be >= 1s: a 0 TTL is a
    // Redis error and a negative one deletes the key immediately.
    expect(ttl).toBe(ACCESS_EXPIRY_MS / 1000);
    expect(ttl).toBeGreaterThan(0);
  });

  it('never writes a zero or negative TTL even for an absurdly small expiry', async () => {
    await revokeUserTokensIssuedBefore(redis, 'user-9', 10, 1_700_000_000_000);
    expect(setex.mock.calls[0]![1]).toBeGreaterThan(0);
  });

  it('marks tokens issued before the write as revoked, and later ones as valid', async () => {
    const now = 1_700_000_000_000;
    await revokeUserTokensIssuedBefore(redis, 'user-9', ACCESS_EXPIRY_MS, now);
    const stored = setex.mock.calls[0]![2];

    expect(isTokenIssuedBeforeEpoch(now / 1000 - 60, stored)).toBe(true);  // old token: dead
    expect(isTokenIssuedBeforeEpoch(now / 1000 + 60, stored)).toBe(false); // fresh token: alive
  });
});
