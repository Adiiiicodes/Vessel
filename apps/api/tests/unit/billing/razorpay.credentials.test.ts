// Razorpay has ONE API host for both test and live — the key pair is the only
// thing deciding whether a checkout touches a real merchant ledger. So the
// test that matters most here is the one proving `test_mode` never silently
// falls back to the live key pair.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resolveRazorpayCredentials } from '../../../src/services/billing/gateway/razorpay.client.js';

const ENV_KEYS = [
  'RAZORPAY_ENVIRONMENT',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
  'RAZORPAY_KEY_ID_TEST',
  'RAZORPAY_KEY_SECRET_TEST',
  'RAZORPAY_WEBHOOK_SECRET_TEST',
] as const;

const saved: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (overrides[key] !== undefined) process.env[key] = overrides[key];
    else delete process.env[key];
  }
}

describe('resolveRazorpayCredentials', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('uses the live set by default — an existing deployment must not silently lose India checkout', () => {
    setEnv({
      RAZORPAY_KEY_ID: 'rzp_live_abc',
      RAZORPAY_KEY_SECRET: 'live_secret',
      RAZORPAY_WEBHOOK_SECRET: 'live_wh',
    });

    expect(resolveRazorpayCredentials()).toEqual({
      environment: 'live',
      keyId: 'rzp_live_abc',
      keySecret: 'live_secret',
      webhookSecret: 'live_wh',
    });
  });

  it('uses the test set under RAZORPAY_ENVIRONMENT=test_mode', () => {
    setEnv({
      RAZORPAY_ENVIRONMENT: 'test_mode',
      RAZORPAY_KEY_ID: 'rzp_live_abc',
      RAZORPAY_KEY_SECRET: 'live_secret',
      RAZORPAY_WEBHOOK_SECRET: 'live_wh',
      RAZORPAY_KEY_ID_TEST: 'rzp_test_xyz',
      RAZORPAY_KEY_SECRET_TEST: 'test_secret',
      RAZORPAY_WEBHOOK_SECRET_TEST: 'test_wh',
    });

    const result = resolveRazorpayCredentials();

    expect(result.environment).toBe('test');
    expect(result.keyId).toBe('rzp_test_xyz');
    // The live values are present and must not leak through.
    expect(result.keySecret).not.toBe('live_secret');
    expect(result.webhookSecret).toBe('test_wh');
  });

  /** The whole reason this resolver exists. */
  it('throws rather than falling back to live keys when test_mode has no test keys', () => {
    setEnv({
      RAZORPAY_ENVIRONMENT: 'test_mode',
      RAZORPAY_KEY_ID: 'rzp_live_abc',
      RAZORPAY_KEY_SECRET: 'live_secret',
    });

    expect(() => resolveRazorpayCredentials()).toThrow(/RAZORPAY_KEY_ID_TEST/);
  });

  it('throws when only half the test pair is configured', () => {
    setEnv({
      RAZORPAY_ENVIRONMENT: 'test_mode',
      RAZORPAY_KEY_ID: 'rzp_live_abc',
      RAZORPAY_KEY_SECRET: 'live_secret',
      RAZORPAY_KEY_ID_TEST: 'rzp_test_xyz',
    });

    expect(() => resolveRazorpayCredentials()).toThrow();
  });

  it('treats an unrecognised value as live, not as test', () => {
    // Matters because the failure modes are asymmetric: guessing "test" here
    // would break a working production checkout on a typo.
    setEnv({
      RAZORPAY_ENVIRONMENT: 'testing',
      RAZORPAY_KEY_ID: 'rzp_live_abc',
      RAZORPAY_KEY_SECRET: 'live_secret',
      RAZORPAY_WEBHOOK_SECRET: 'live_wh',
    });

    expect(resolveRazorpayCredentials().environment).toBe('live');
  });
});
