// The environment schema, composed from eleven domain slices.
//
// It was one 955-line object holding 207 keys, which meant every question about
// a single variable began by scrolling. The slice is the unit of reading now: to
// understand the sandbox you open sandbox.ts and see its keys, not all 180.
//
// Composition is a flat spread, so the resulting schema — and therefore `Env`,
// and therefore every `env.SOME_KEY` read in app.config.ts — is exactly what the
// single file produced. This changes where keys live and nothing else.

import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { TypeCompiler } from '@sinclair/typebox/compiler';

import { serverEnvSchema } from './server.js';
import { databaseEnvSchema } from './database.js';
import { authEnvSchema } from './auth.js';
import { sandboxEnvSchema } from './sandbox.js';
import { previewEnvSchema } from './preview.js';
import { agentEnvSchema } from './agent.js';
import { mediaEnvSchema } from './media.js';
import { storageEnvSchema } from './storage.js';
import { billingEnvSchema } from './billing.js';
import { integrationsEnvSchema } from './integrations.js';
import { retentionEnvSchema } from './retention.js';

const EnvSchema = Type.Object({
  ...serverEnvSchema,
  ...databaseEnvSchema,
  ...authEnvSchema,
  ...sandboxEnvSchema,
  ...previewEnvSchema,
  ...agentEnvSchema,
  ...mediaEnvSchema,
  ...storageEnvSchema,
  ...billingEnvSchema,
  ...integrationsEnvSchema,
  ...retentionEnvSchema,
});


export type Env = Static<typeof EnvSchema>;

const envChecker = TypeCompiler.Compile(EnvSchema);

/**
 * Parse and validate environment variables at startup.
 * Throws with clear error messages if required vars are missing.
 */
export function parseEnv(): Env {
  // Spread into a plain object so Value.Default can inject schema defaults
  // without mutating the read-only process.env.
  const raw: Record<string, unknown> = { ...process.env };

  // Strip null values so Value.Default can replace them with schema defaults.
  // If a corrupt env file sets a key to null (e.g. JSON-format save), TypeBox
  // reports "Expected string" even though Value.Default would fill it in — but
  // only for truly absent keys, not for keys that are present with null values.
  for (const key of Object.keys(raw)) {
    if (raw[key] === null) delete raw[key];
  }

  // Apply default values declared in the schema for any missing vars.
  // TypeBox's Check() does NOT auto-apply defaults — it only validates what
  // is present. Without this step, vars like PORT, LOG_LEVEL, KAFKA_BROKERS
  // etc. would fail as "Required property" if omitted from .env.production.
  Value.Default(EnvSchema, raw);

  if (!envChecker.Check(raw)) {
    const errors = [...envChecker.Errors(raw)];
    const missing = errors.map((e) => `${e.path}: ${e.message}`).join('\n');
    throw new Error(`Environment validation failed:\n${missing}`);
  }

  return raw as unknown as Env;
}

/**
 * Additional secrets validation for production.
 * Some vars have empty-string defaults (valid in dev) but MUST be non-empty
 * in production — a running instance with blank payment or auth secrets is a
 * security incident waiting to happen.
 *
 * Call this after parseEnv() in server.ts when NODE_ENV=production.
 */
export function validateProductionSecrets(env: Env): void {
  if (env.NODE_ENV !== 'production') return;

  // Checked FIRST — this is a more fundamental misconfiguration than a missing
  // secret, and reporting it first makes the cause unambiguous.
  //

  // Secrets that are optional in dev but mandatory in production
  const required: Array<keyof Env> = [
    // Inter-service auth — an empty secret makes every internal callback refuse
    // traffic, so a production boot without it is a broken deploy, not a lax one.
    'INTERNAL_SHARED_SECRET',
    // Vercel integration — RELAXED to optional (no Vercel creds at launch).
    // Re-add VERCEL_CLIENT_ID / VERCEL_CLIENT_SECRET / VERCEL_TOKEN_ENCRYPTION_KEY
    // to this list when the Vercel deploy integration goes live.
    // GitHub App — every production instance must be wired to a real app
    'GITHUB_APP_ID',
    'GITHUB_PRIVATE_KEY',
    'GITHUB_WEBHOOK_SECRET',
    'GITHUB_TOKEN_ENCRYPTION_KEY',
    'PREVIEW_TOKEN_SECRET',
    // No payment-processor credentials. `DODO_PAYMENTS_API_KEY`,
    // `DODO_PAYMENTS_WEBHOOK_KEY`, the environment-dependent Razorpay trio and
    // `APP_BASE_URL` (which existed to build payment-return URLs) were all
    // demanded here, and every one of them was demanded on behalf of the
    // gateway ADR-0008 removed. A production boot check that insists on
    // credentials for a system that is not installed teaches operators to
    // invent values, which is worse than not checking.
  ];

  const blank = required.filter((key) => !env[key]);

  if (blank.length > 0) {
    throw new Error(
      `Production secrets are missing or empty:\n  ${blank.join('\n  ')}\n` +
      'Set these in .env.production before deploying.',
    );
  }


  // GITHUB_PRIVATE_KEY is base64-encoded PEM. Decode at boot and verify the
  // result looks like a real private key — catches the silent-failure mode
  // flagged by AUDIT-065 where an empty / corrupt env value boots cleanly
  // but produces cryptic RSA errors at first use of the GitHub App client.
  const decoded = Buffer.from(env.GITHUB_PRIVATE_KEY, 'base64').toString('utf-8');
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(decoded)) {
    throw new Error(
      'GITHUB_PRIVATE_KEY did not decode to a PEM private key. ' +
      'Verify the env var contains the base64-encoded contents of the ' +
      'GitHub App\'s .pem file (no surrounding quotes, no whitespace).',
    );
  }
}
