// Per-user access-token epoch — bulk revocation for credential changes.
//
// WHY THIS EXISTS
// ---------------
// Access tokens are stateless: `plugins/auth.ts` validates signature + issuer +
// a per-`jti` Redis blocklist. The blocklist can only kill a token whose `jti`
// we happen to know — i.e. the one on the request that asked for the logout.
// It cannot express "kill every token this user currently holds", because we
// never store the set of live `jti`s.
//
// That gap mattered because `JWT_ACCESS_EXPIRY` defaults to 7d (config/env.ts).
// Deleting the `sessions` rows (as password reset did) only kills *refresh*
// tokens; a stolen access token kept working for up to a week afterwards. So
// "I changed my password to lock the attacker out" did not do that — which is
// precisely the promise `resetPassword`'s docstring makes.
//
// A single per-user timestamp closes it: on a credential change we record
// "every token issued before now is dead", and the auth hook compares the
// token's `iat` against it. One Redis key per user, not one per token.
//
// NOTE ON `iat` GRANULARITY: JWT `iat` is in whole SECONDS, so a token minted
// in the same second as the epoch write can compare equal. We therefore reject
// only on a STRICT `iat < epochSeconds`, and callers that mint a replacement
// token after bumping the epoch are safe. See `isTokenIssuedBeforeEpoch`.

import type { Redis } from 'ioredis';

const EPOCH_PREFIX = 'revoked:user:';

export function userEpochKey(userId: string): string {
  return `${EPOCH_PREFIX}${userId}`;
}

/**
 * Mark every access token issued for `userId` up to now as revoked.
 *
 * `accessExpiryMs` is the access-token lifetime and becomes the key's TTL: once
 * no token older than the epoch can still be valid, the key is worthless and
 * expires itself. That bounds storage at O(users who changed a credential in
 * the last access-token TTL) rather than growing forever.
 *
 * The TTL is a parameter rather than a `config` import so this module stays
 * free of the env-dependent config graph — it is imported by the request hot
 * path and by tests that have no environment.
 */
export async function revokeUserTokensIssuedBefore(
  redis: Redis,
  userId: string,
  accessExpiryMs: number,
  now: number = Date.now(),
): Promise<void> {
  const ttlSeconds = Math.max(1, Math.floor(accessExpiryMs / 1000));
  await redis.setex(userEpochKey(userId), ttlSeconds, String(now));
}

/**
 * True when `iat` (JWT seconds-since-epoch) predates the stored revocation
 * epoch — i.e. the token was minted before the user's last credential change.
 *
 * Returns false when there is no epoch, when it is unparseable, or when `iat`
 * is missing: this is a revocation check, and an absent/corrupt epoch must not
 * silently invalidate every token for that user.
 */
export function isTokenIssuedBeforeEpoch(
  iat: number | undefined,
  rawEpochMs: string | null,
): boolean {
  if (!rawEpochMs || iat === undefined) return false;

  const epochMs = Number(rawEpochMs);
  if (!Number.isFinite(epochMs)) return false;

  // Compare in whole seconds, and only reject a STRICTLY older token — see the
  // `iat` granularity note above.
  return iat < Math.floor(epochMs / 1000);
}
