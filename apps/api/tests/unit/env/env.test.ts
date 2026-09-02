// Unit tests for environment validation
// parseEnv is the first line of defence against misconfigured deployments.
// validateProductionSecrets ensures secrets can never be blank in production.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { parseEnv, validateProductionSecrets } from '../../../src/config/env/index.js';

// Base64-encoded stub PEM. validateProductionSecrets decodes GITHUB_PRIVATE_KEY
// and asserts it contains the PEM marker — a plain placeholder like 'c29tZWtleQ=='
// no longer passes that shape check.
const FAKE_GITHUB_PRIVATE_KEY_B64 = Buffer.from(
  '-----BEGIN PRIVATE KEY-----\nFAKEKEYDATA\n-----END PRIVATE KEY-----',
).toString('base64');

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Minimal set of required env vars that parseEnv needs to succeed. */
function minimalEnv(): Record<string, string> {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    JWT_PUBLIC_KEY: '-----BEGIN PUBLIC KEY-----\nfake\n-----END PUBLIC KEY-----',
    INTERNAL_SHARED_SECRET: 'super-secret-internal-key',
    SUPABASE_S3_ENDPOINT: 'https://storage.supabase.co',
    SUPABASE_S3_ACCESS_KEY_ID: 'access-key',
    SUPABASE_S3_SECRET_ACCESS_KEY: 'secret-key',
  };
}

/** Save and restore process.env around each test. */
let savedEnv: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
  // Clear all env vars for isolation
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
});
afterEach(() => {
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

// ── parseEnv — happy path ──────────────────────────────────────────────────────

describe('parseEnv — valid environment', () => {
  it('parses successfully with all required vars set', () => {
    Object.assign(process.env, minimalEnv());
    expect(() => parseEnv()).not.toThrow();
  });

  it('returns an object with the expected shape', () => {
    Object.assign(process.env, minimalEnv());
    const env = parseEnv();
    expect(env.NODE_ENV).toBe('test');
    expect(env.DATABASE_URL).toBe('postgresql://localhost:5432/test');
    expect(env.REDIS_URL).toBe('redis://localhost:6379');
  });

  it('applies schema defaults for optional vars', () => {
    Object.assign(process.env, minimalEnv());
    const env = parseEnv();
    // Defaults from the schema
    expect(env.PORT).toBe('3000');
    expect(env.HOST).toBe('0.0.0.0');
    // `vessel`, not the old `microdolphin`: the same literal both Go
    // services compile in, so the three processes agree with no .env at all.
    // See src/config/env/jwt-issuer.test.ts.
    expect(env.JWT_ISSUER).toBe('vessel');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.WARM_POOL_TARGET_SIZE).toBe('5');
  });

  it('accepts all valid NODE_ENV values', () => {
    for (const nodeEnv of ['development', 'production', 'test'] as const) {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, minimalEnv(), { NODE_ENV: nodeEnv });
      const env = parseEnv();
      expect(env.NODE_ENV).toBe(nodeEnv);
    }
  });
});

// ── parseEnv — missing required vars ──────────────────────────────────────────

describe('parseEnv — missing required vars throws', () => {
  it('throws when DATABASE_URL is absent', () => {
    const env = minimalEnv();
    delete env.DATABASE_URL;
    Object.assign(process.env, env);
    expect(() => parseEnv()).toThrow('Environment validation failed');
  });

  it('throws when REDIS_URL is absent', () => {
    const env = minimalEnv();
    delete env.REDIS_URL;
    Object.assign(process.env, env);
    expect(() => parseEnv()).toThrow('Environment validation failed');
  });

  // The inverse of what this used to assert, and deliberately so. T059 removed
  // JWT_PRIVATE_KEY from this service's environment: it stopped signing tokens
  // when apps/auth took over /auth/*, and a process that only verifies must not
  // be handed a signing key — one it cannot read is one it cannot leak. A
  // future change that reinstates the key as required would fail here, which is
  // the point.
  it('does NOT require JWT_PRIVATE_KEY — this service verifies, it does not sign', () => {
    const env = minimalEnv();
    delete env.JWT_PRIVATE_KEY;
    Object.assign(process.env, env);
    expect(() => parseEnv()).not.toThrow();
  });

  it('throws when JWT_PUBLIC_KEY is absent', () => {
    const env = minimalEnv();
    delete env.JWT_PUBLIC_KEY;
    Object.assign(process.env, env);
    expect(() => parseEnv()).toThrow('Environment validation failed');
  });

  it('throws when NODE_ENV has an invalid value', () => {
    Object.assign(process.env, minimalEnv(), { NODE_ENV: 'staging' });
    expect(() => parseEnv()).toThrow('Environment validation failed');
  });

  it('error message names the missing variable', () => {
    const env = minimalEnv();
    delete env.DATABASE_URL;
    Object.assign(process.env, env);
    try {
      parseEnv();
      expect.fail('should have thrown');
    } catch (e) {
      expect((e as Error).message).toContain('DATABASE_URL');
    }
  });
});

// ── validateProductionSecrets ──────────────────────────────────────────────────

describe('validateProductionSecrets', () => {
  it('does nothing in development', () => {
    Object.assign(process.env, minimalEnv(), { NODE_ENV: 'development' });
    const env = parseEnv();
    expect(() => validateProductionSecrets(env)).not.toThrow();
  });

  it('does nothing in test', () => {
    Object.assign(process.env, minimalEnv());
    const env = parseEnv();
    expect(() => validateProductionSecrets(env)).not.toThrow();
  });

  // Wave-2 security audit: TEST_MODE is not a credential. The `x-lab-token`
  // header it honours is never compared against any value, so with TEST_MODE=true
  // in production ANY authenticated user can add that header and bypass rate
  // limiting plus both generation billing paths (balance check + deduction +
  // media-clip deduction) — unmetered LLM and fal.ai spend. `.env.example` ships
  // TEST_MODE=true for the local lab UI, so a copied deploy inherits it.
  // A comment is not an interlock; boot must fail.

  it('does not complain about TEST_MODE when it is disabled in production', () => {
    // This env is missing the production secrets, so it still throws — but the
    // failure must be about those secrets, never about TEST_MODE.
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'production',
    });
    const env = parseEnv();
    expect(() => validateProductionSecrets(env)).not.toThrow(/TEST_MODE/);
  });

  it('allows TEST_MODE outside production', () => {
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'development',
    });
    const env = parseEnv();
    expect(() => validateProductionSecrets(env)).not.toThrow();
  });

  it('throws in production when GITHUB_APP_ID is empty', () => {
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'production',
      GITHUB_APP_ID: '',         // blank = not configured
      GITHUB_PRIVATE_KEY: '',
      GITHUB_WEBHOOK_SECRET: '',
      GITHUB_TOKEN_ENCRYPTION_KEY: '',
    });
    const env = parseEnv();
    expect(() => validateProductionSecrets(env)).toThrow('Production secrets are missing');
  });

  it('throws in production and lists the missing secrets', () => {
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'production',
      GITHUB_APP_ID: '',
      GITHUB_PRIVATE_KEY: '',
      GITHUB_WEBHOOK_SECRET: '',
      GITHUB_TOKEN_ENCRYPTION_KEY: '',
    });
    const env = parseEnv();
    try {
      validateProductionSecrets(env);
      expect.fail('should have thrown');
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('GITHUB_APP_ID');
      expect(msg).toContain('GITHUB_PRIVATE_KEY');
    }
  });

  it('passes in production when all required secrets are set', () => {
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'production',
      GITHUB_APP_ID: 'app-12345',
      GITHUB_PRIVATE_KEY: FAKE_GITHUB_PRIVATE_KEY_B64,
      GITHUB_WEBHOOK_SECRET: 'webhook-secret-value',
      GITHUB_TOKEN_ENCRYPTION_KEY: 'encryption-key-value',
      PREVIEW_TOKEN_SECRET: 'preview-token-secret-value',
      CONTAINER_ENCRYPTION_KEY: 'container-encryption-key-value',
      VERCEL_CLIENT_ID: 'vercel-client-id',
      VERCEL_CLIENT_SECRET: 'vercel-client-secret',
      VERCEL_TOKEN_ENCRYPTION_KEY: 'vercel-encryption-key',
      // Payment processors — newly required
      DODO_PAYMENTS_API_KEY: 'dodo_live_xxxxx',
      DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_xxxxx',
      RAZORPAY_KEY_ID: 'rzp_live_key_id',
      RAZORPAY_KEY_SECRET: 'rzp_live_key_secret',
      RAZORPAY_WEBHOOK_SECRET: 'rzp-webhook-secret',
      APP_BASE_URL: 'https://app.microdolphin.com',
    });
    const env = parseEnv();
    expect(() => validateProductionSecrets(env)).not.toThrow();
  });

  it('throws in production when PREVIEW_TOKEN_SECRET is missing', () => {
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'production',
      GITHUB_APP_ID: 'app-12345',
      GITHUB_PRIVATE_KEY: FAKE_GITHUB_PRIVATE_KEY_B64,
      GITHUB_WEBHOOK_SECRET: 'webhook-secret-value',
      GITHUB_TOKEN_ENCRYPTION_KEY: 'encryption-key-value',
      // PREVIEW_TOKEN_SECRET intentionally absent — defaults to ''
    });
    const env = parseEnv();
    try {
      validateProductionSecrets(env);
      expect.fail('should have thrown');
    } catch (e) {
      expect((e as Error).message).toContain('PREVIEW_TOKEN_SECRET');
    }
  });

  it('throws in production when INTERNAL_SHARED_SECRET is empty', () => {
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'production',
      INTERNAL_SHARED_SECRET: '', // explicitly blank — auth bypass risk
      GITHUB_APP_ID: 'app-12345',
      GITHUB_PRIVATE_KEY: FAKE_GITHUB_PRIVATE_KEY_B64,
      GITHUB_WEBHOOK_SECRET: 'webhook-secret',
      GITHUB_TOKEN_ENCRYPTION_KEY: 'enc-key',
      PREVIEW_TOKEN_SECRET: 'preview-secret',
      VERCEL_CLIENT_ID: 'vercel-id',
      VERCEL_CLIENT_SECRET: 'vercel-secret',
      VERCEL_TOKEN_ENCRYPTION_KEY: 'vercel-enc-key',
    });
    const env = parseEnv();
    try {
      validateProductionSecrets(env);
      expect.fail('should have thrown');
    } catch (e) {
      expect((e as Error).message).toContain('INTERNAL_SHARED_SECRET');
    }
  });

  it('lists INTERNAL_SHARED_SECRET among missing secrets in the error message', () => {
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'production',
      INTERNAL_SHARED_SECRET: '',
      // leave all GitHub/Vercel/Preview blank too so multiple are listed
    });
    const env = parseEnv();
    try {
      validateProductionSecrets(env);
      expect.fail('should have thrown');
    } catch (e) {
      expect((e as Error).message).toContain('INTERNAL_SHARED_SECRET');
      expect((e as Error).message).toContain('Production secrets are missing');
    }
  });

  it('passes in production when INTERNAL_SHARED_SECRET is set alongside other required secrets', () => {
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'production',
      INTERNAL_SHARED_SECRET: 'a-strong-secret-value-that-is-set',
      GITHUB_APP_ID: 'app-12345',
      GITHUB_PRIVATE_KEY: FAKE_GITHUB_PRIVATE_KEY_B64,
      GITHUB_WEBHOOK_SECRET: 'webhook-secret-value',
      GITHUB_TOKEN_ENCRYPTION_KEY: 'encryption-key-value',
      PREVIEW_TOKEN_SECRET: 'preview-token-secret-value',
      CONTAINER_ENCRYPTION_KEY: 'container-encryption-key-value',
      VERCEL_CLIENT_ID: 'vercel-client-id',
      VERCEL_CLIENT_SECRET: 'vercel-client-secret',
      VERCEL_TOKEN_ENCRYPTION_KEY: 'vercel-encryption-key',
      DODO_PAYMENTS_API_KEY: 'dodo_live_xxxxx',
      DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_xxxxx',
      RAZORPAY_KEY_ID: 'rzp_live_key_id',
      RAZORPAY_KEY_SECRET: 'rzp_live_key_secret',
      RAZORPAY_WEBHOOK_SECRET: 'rzp-webhook-secret',
      APP_BASE_URL: 'https://app.microdolphin.com',
    });
    const env = parseEnv();
    expect(() => validateProductionSecrets(env)).not.toThrow();
  });

  // ── NO PAYMENT-PROCESSOR SECRETS ARE REQUIRED ────────────────────────────
  //
  // Seven assertions lived here, one per credential: DODO_PAYMENTS_API_KEY,
  // DODO_PAYMENTS_WEBHOOK_KEY, the Razorpay trio, APP_BASE_URL, and one that
  // they are all listed together. Every one of them demanded a secret on
  // behalf of the payment gateway ADR-0008 removed, and a production boot check
  // that insists on credentials for a system that is not installed teaches
  // operators to invent values — which is worse than not checking. The
  // assertion that replaces them is that NONE of it is demanded any more.

  it('does not require any payment-processor secret in production', () => {
    Object.assign(process.env, minimalEnv(), {
      NODE_ENV: 'production',
      INTERNAL_SHARED_SECRET: 'a-strong-secret',
      GITHUB_APP_ID: 'app-12345',
      GITHUB_PRIVATE_KEY: FAKE_GITHUB_PRIVATE_KEY_B64,
      GITHUB_WEBHOOK_SECRET: 'webhook-secret',
      GITHUB_TOKEN_ENCRYPTION_KEY: 'enc-key',
      PREVIEW_TOKEN_SECRET: 'preview-secret',
      CONTAINER_ENCRYPTION_KEY: 'container-enc-key',
      VERCEL_CLIENT_ID: 'vercel-id',
      VERCEL_CLIENT_SECRET: 'vercel-secret',
      VERCEL_TOKEN_ENCRYPTION_KEY: 'vercel-enc-key',
      // No DODO_*, no RAZORPAY_*, no APP_BASE_URL. This used to throw.
    });
    const env = parseEnv();
    expect(() => validateProductionSecrets(env)).not.toThrow();
  });

  it('has no APP_BASE_URL in the schema at all', async () => {
    // The variable existed to build payment-return URLs and had no other
    // reader, so it left the schema with the gateway. `APP_FRONTEND_URL` is the
    // OAuth redirect base and stays. Asserted against the SLICE rather than a
    // parsed env: `parseEnv` passes unknown keys through, so a value set in the
    // environment would still be visible on the object either way — what
    // changed is that nothing declares or reads it.
    const { serverEnvSchema } = await import('../../../src/config/env/server.js');
    expect(Object.keys(serverEnvSchema)).not.toContain('APP_BASE_URL');
    expect(Object.keys(serverEnvSchema)).toContain('APP_FRONTEND_URL');
  });
});