// Access-token VERIFICATION. This process does not mint tokens any more.
//
// Signing lives in the Go auth service (`apps/auth/internal/token`) since M2,
// and `services/auth` — with `utils/jwt.util.ts`, which did both halves — was
// deleted with it (T059). What survives here is the half every authenticated
// request still needs: check the RS256 signature against the public key, pin
// the issuer, and refuse a refresh token presented as an access token.
//
// > [!important] THREE THINGS MUST MATCH THE GO SIGNER EXACTLY.
// > The two services are one authentication system, and a divergence in any of
// > these is a 401 on every request with both halves individually correct:
// >
// >   1. **The algorithm is pinned to RS256** and passed as `algorithms`, not
// >      inferred from the token. A verifier that trusts the token's own `alg`
// >      header accepts `alg: none` and `alg: HS256` signed with the public key
// >      — the two oldest JWT vulnerabilities there are.
// >   2. **The issuer is pinned** to `config.jwt.issuer`, which defaults to
// >      `vessel` — the same value both Go services compile in, so the three
// >      halves of this authentication system agree with no environment at all.
// >      They did not always: this default was `microdolphin` until the
// >      post-M6 fix, and reconciling it took a hand-written repo-root `.env`
// >      that a fresh clone did not have (sign-in succeeded, every request
// >      after it was 401). `JWT_ISSUER` overrides it, and must then be set on
// >      the API, authd AND the hub together.
// >   3. **`type` must be `access`.** Both tokens are signed by the same key
// >      with the same issuer, so nothing but this claim stops a 168-hour
// >      refresh token being spent as a one-hour access token.
//
// THE PRIVATE KEY IS DELIBERATELY NOT AVAILABLE HERE. `JWT_PRIVATE_KEY` was
// removed from this app's environment schema in T059: a process that only
// verifies has no use for a signing key, and one it cannot read is one it
// cannot leak.

import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';

const ALGORITHM = 'RS256';

/**
 * The decoded access-token payload, as `apps/auth/internal/token` mints it.
 *
 * Kept structurally identical to the `AccessTokenPayload` that lived in
 * `services/auth/types/auth.types.ts`: `sub` is the user id, `jti` names the
 * token for the `revoked:{jti}` blocklist, and `iat` is compared against the
 * per-user revocation epoch (see token-epoch.util.ts).
 */
export interface AccessTokenPayload {
  sub: string; // User ID
  iat: number; // Issued at (whole SECONDS — see token-epoch.util.ts)
  exp: number; // Expiration
  jti: string; // Token ID (for revocation)
  type: 'access';
}

/**
 * Verify and decode an access token.
 * Throws on invalid/expired tokens.
 */
export async function verifyAccessToken(token: string): Promise<AccessTokenPayload> {
  return new Promise((resolve, reject) => {
    jwt.verify(
      token,
      config.jwt.publicKey,
      {
        algorithms: [ALGORITHM],
        issuer: config.jwt.issuer,
      },
      (err: jwt.VerifyErrors | null, decoded: unknown) => {
        if (err) {
          reject(err);
          return;
        }

        // Validate the decoded object has the expected shape before narrowing
        if (
          !decoded ||
          typeof decoded !== 'object' ||
          !('type' in decoded) ||
          !('sub' in decoded) ||
          !('jti' in decoded)
        ) {
          reject(new Error('Malformed token payload'));
          return;
        }

        const payload = decoded as AccessTokenPayload;
        if (payload.type !== 'access') {
          reject(new Error('Invalid token type'));
          return;
        }

        resolve(payload);
      },
    );
  });
}
