// server/ — Process, HTTP surface and public URLs.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const serverEnvSchema = {
  // Server
  NODE_ENV: Type.Union([
    Type.Literal('development'),
    Type.Literal('production'),
    Type.Literal('test'),
  ]),
  PORT: Type.String({ default: '3000' }),
  HOST: Type.String({ default: '0.0.0.0' }),
  // CORS — comma-separated list of allowed origins
  CORS_ORIGINS: Type.String({ default: 'http://localhost:5173,http://localhost:3001,http://localhost:3000,https://app.microdolphin.com' }),
  // Rate limiting
  RATE_LIMIT_MAX: Type.String({ default: '100' }),
  RATE_LIMIT_WINDOW: Type.String({ default: '60000' }),
  // Number of trusted reverse-proxy hops in front of this service.
  // Set to the exact number of load-balancer / ingress hops so Fastify can
  // correctly resolve request.ip without being spoofable via X-Forwarded-For.
  TRUST_PROXY_HOPS: Type.String({ default: '1' }),
  // Logging
  LOG_LEVEL: Type.String({ default: 'info' }),
  // Frontend base URL — used to redirect users after OAuth completes
  // e.g. https://app.microdolphin.com  (no trailing slash)
  APP_FRONTEND_URL: Type.String({ default: 'http://localhost:5173' }),
  // App base URL — used by Stripe and Cashfree gateway clients to build
  // return URLs (success/cancel/webhook). Same value as APP_FRONTEND_URL in
  // most setups; kept distinct so payment-return paths can point to a
  // dedicated landing page if needed. Without this set, both gateways throw
  // "APP_BASE_URL is not configured" at first checkout attempt.
  APP_BASE_URL: Type.String({ default: '' }),

  // Anything but 'false' lets pino-pretty run (subject to a TTY check). Matches the
  // pre-existing `!== 'false'` read in utils/logger.ts.
  LOG_PRETTY: Type.String({ default: 'true' }),
};
