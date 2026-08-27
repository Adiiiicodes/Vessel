// Password hashing — for the ONE feature this service still owns that touches
// a password: `POST /users/me/password` (services/user/user.service.ts).
//
// Registration, login and password reset moved to the Go auth service in M2 and
// `services/auth/utils/password.util.ts` was deleted with the rest of it
// (T059). This file is what change-password needs, and nothing more:
// `generateSecureToken` went with the refresh-token and reset-token minting it
// existed for.
//
// > [!warning] TWO WRITERS, ONE `users.password_hash` COLUMN.
// > `apps/auth/internal/httpapi/handler.go` hashes with bcrypt at cost 12
// > against the same column, and the cost is not a tuning knob while that is
// > true: bcrypt encodes its cost in the hash, so an OLD hash still verifies at
// > whatever cost produced it, but a NEW hash written here at a different cost
// > is a silent divergence between two writers of one column. Change it in both
// > services or in neither.
// >
// > The 72-byte limit is the sharper edge. bcrypt uses the password as a
// > Blowfish key and reads at most 72 bytes; `node.bcrypt.js` — which produced
// > every hash already in this database — SILENTLY TRUNCATES there, while Go's
// > `x/crypto/bcrypt` refuses a longer password outright. The Go service
// > therefore truncates to 72 bytes explicitly (`bcryptMaxBytes`) so that a
// > 128-character password set through one service still verifies through the
// > other. Nothing is truncated here on purpose: this file is the reference
// > behaviour the Go side was written to match, and re-implementing the cut in
// > JavaScript would mean slicing a UTF-8 string by bytes — which can split a
// > multi-byte character and hand bcrypt different bytes than node's own
// > truncation does, breaking exactly the users it was meant to protect.

import bcrypt from 'bcrypt';

const BCRYPT_ROUNDS = 12;

/**
 * Hash a password using bcrypt.
 * bcrypt.hash is async and uses libuv thread pool - does not block event loop.
 */
export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

/**
 * Verify a password against a hash.
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}
