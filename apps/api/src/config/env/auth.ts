// auth/ — Token VERIFICATION and service-to-service authentication.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.
//
// T059 removed eight keys from this slice, and the list is the point: this
// service stopped SIGNING. JWT_PRIVATE_KEY, JWT_REFRESH_EXPIRY, GOOGLE_CLIENT_ID,
// the four APPLE_* and the two RESEND_* were read only by `services/auth`,
// which the Go auth service replaced. They are still real variables — apps/auth
// reads JWT_PRIVATE_KEY and the OAuth ones, `scripts/gen-dev-secrets.sh` still
// generates the keypair into infra/compose/env/api.env, and both containers
// still load that one file — but they are no longer part of THIS process's
// environment, so they are not in THIS schema. `.env.example` is generated from
// these slices and therefore no longer lists them; `authd --help` and
// docs/specs/auth.md document what the auth service needs.
//
// Dropping JWT_PRIVATE_KEY is the one that is a decision rather than tidying:
// a process that only verifies has no use for a signing key, and a key it
// cannot read is a key it cannot leak.

import { Type } from '@sinclair/typebox';

export const authEnvSchema = {
  // JWT — VERIFICATION ONLY. The public key must be the pair of the private key
  // apps/auth signs with (one api.env, so there is nothing to drift), and the
  // issuer must match what apps/auth is configured with: `microdolphin` here,
  // NOT the Go service's compiled-in default of `vessel`.
  JWT_PUBLIC_KEY: Type.String({ description: 'RS256 public key (PEM)' }),
  // NO LONGER THE TOKEN LIFETIME. apps/auth mints one-hour access tokens
  // (JWT_ACCESS_EXPIRY is pinned to 1h on the auth container); this value is
  // what the API uses as the TTL on the revocation records it writes —
  // `revoked:{jti}` on account deletion and `revoked:user:{id}` on a password
  // change. 7d is therefore 168x longer than it needs to be, which errs in the
  // safe direction (a revocation outliving the token it revokes) and should be
  // brought down to the real access TTL when one number can serve both.
  JWT_ACCESS_EXPIRY: Type.String({ default: '7d' }),
  JWT_ISSUER: Type.String({ default: 'microdolphin' }),
  // THE internal shared secret. One value authenticates every hop that does not
  // carry a user JWT: sandbox -> API callbacks, the preview-registration
  // callback, and the API -> in-container agent direction. Optional at boot so
  // dev needs no secret material; validateProductionSecrets makes it mandatory
  // in production. Empty means the callback preHandlers refuse every request
  // (loud-fail is safer than silent allow) — see internalAuthSecrets below.
  INTERNAL_SHARED_SECRET: Type.String({ default: '' }),
  // mTLS for internal service hops (B9). Off by default — V1 uses the
  // shared-secret header. Flip to 'true' on V2 deploys once Envoy is
  // terminating mTLS in front of CoreService and cert files exist on disk.
  INTERNAL_MTLS_ENABLED: Type.String({ default: 'false' }),
  INTERNAL_MTLS_CA_PATH: Type.String({ default: '/etc/microdolphin/ca.crt' }),
  INTERNAL_MTLS_CLIENT_CERT_PATH: Type.String({ default: '/etc/microdolphin/core-services.crt' }),
  INTERNAL_MTLS_CLIENT_KEY_PATH: Type.String({ default: '/etc/microdolphin/core-services.key' }),
};
