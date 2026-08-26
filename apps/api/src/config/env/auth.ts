// auth/ — User authentication (JWT signing, OAuth providers, transactional email) and service-to-service authentication.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const authEnvSchema = {
  // JWT
  JWT_PRIVATE_KEY: Type.String({ description: 'RS256 private key (PEM)' }),
  JWT_PUBLIC_KEY: Type.String({ description: 'RS256 public key (PEM)' }),
  JWT_ACCESS_EXPIRY: Type.String({ default: '7d' }),
  JWT_REFRESH_EXPIRY: Type.String({ default: '180d' }),
  JWT_ISSUER: Type.String({ default: 'microdolphin' }),
  // Google OAuth
  GOOGLE_CLIENT_ID: Type.String({ default: '' }),
  // Sign in with Apple (BE-5) — ALL optional so the server boots without them.
  // When APPLE_CLIENT_ID is unset, POST /auth/apple returns 503 (not configured).
  // Verifying an Apple id_token only needs the audience (Service ID); the
  // Team ID / Key ID / private key are needed for the authorization-code
  // exchange variant, scaffolded for future use.
  APPLE_CLIENT_ID: Type.String({ default: '', description: 'Apple Service ID (OAuth client_id / id_token audience)' }),
  APPLE_TEAM_ID: Type.String({ default: '' }),
  APPLE_KEY_ID: Type.String({ default: '' }),
  // Base64-encoded contents of the .p8 private key. Empty = code-exchange disabled.
  APPLE_PRIVATE_KEY: Type.String({ default: '' }),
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
  // Transactional email — Resend (BE-2 password reset)
  // Leave RESEND_API_KEY empty in dev — the mailer falls back to log-only mode.
  RESEND_API_KEY: Type.String({ default: '' }),
  // "From" address shown to recipients. Must be from a domain verified in Resend.
  RESEND_FROM_EMAIL: Type.String({ default: 'noreply@vessel.local' }),
};
