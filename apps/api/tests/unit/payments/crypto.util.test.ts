import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  encryptSecret,
  decryptSecret,
  generateProjectToken,
  hashProjectToken,
  tokenHashEquals,
  generateRelaySecret,
  signPayload,
  verifyPayloadSignature,
  PaymentCryptoError,
} from '../../../src/services/payments/crypto.util.js';

const KEK = randomBytes(32).toString('base64');
const OTHER_KEK = randomBytes(32).toString('base64');
const ctx = { ownerId: 'project-1', purpose: 'razorpay_oauth_token' };

describe('envelope encryption', () => {
  it('round-trips a secret', () => {
    const secret = 'rzp_oauth_access_token_value';
    expect(decryptSecret(encryptSecret(secret, KEK, ctx), KEK, ctx)).toBe(secret);
  });

  it('produces a different ciphertext every time, so equal secrets are not linkable', () => {
    const a = encryptSecret('same', KEK, ctx);
    const b = encryptSecret('same', KEK, ctx);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, KEK, ctx)).toBe(decryptSecret(b, KEK, ctx));
  });

  it('refuses a KEK that is not 32 bytes, naming the variable', () => {
    expect(() => encryptSecret('x', randomBytes(16).toString('base64'), ctx)).toThrow(
      /PAYMENTS_KEK/,
    );
  });

  it('fails under a different KEK', () => {
    const envelope = encryptSecret('secret', KEK, ctx);
    expect(() => decryptSecret(envelope, OTHER_KEK, ctx)).toThrow(PaymentCryptoError);
  });

  it('binds the ciphertext to its owner — a row lifted into another project will not open', () => {
    const envelope = encryptSecret('secret', KEK, ctx);
    expect(() =>
      decryptSecret(envelope, KEK, { ownerId: 'project-2', purpose: 'razorpay_oauth_token' }),
    ).toThrow(PaymentCryptoError);
  });

  it('binds the ciphertext to its purpose — a relay secret cannot be read as an OAuth token', () => {
    const envelope = encryptSecret('secret', KEK, ctx);
    expect(() =>
      decryptSecret(envelope, KEK, { ownerId: 'project-1', purpose: 'relay_secret' }),
    ).toThrow(PaymentCryptoError);
  });

  it('detects tampering with the ciphertext', () => {
    const parts = encryptSecret('secret', KEK, ctx).split('.');
    const flipped = Buffer.from(parts[6] as string, 'base64url');
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    parts[6] = flipped.toString('base64url');
    expect(() => decryptSecret(parts.join('.'), KEK, ctx)).toThrow(PaymentCryptoError);
  });

  it('detects tampering with the wrapped data key', () => {
    const parts = encryptSecret('secret', KEK, ctx).split('.');
    const flipped = Buffer.from(parts[3] as string, 'base64url');
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    parts[3] = flipped.toString('base64url');
    expect(() => decryptSecret(parts.join('.'), KEK, ctx)).toThrow(PaymentCryptoError);
  });

  it('rejects a malformed or wrong-version envelope', () => {
    expect(() => decryptSecret('not-an-envelope', KEK, ctx)).toThrow(/Malformed/);
    expect(() => decryptSecret('v2.a.b.c.d.e.f', KEK, ctx)).toThrow(/Malformed/);
  });

  it('gives the same opaque message however it failed, so it is not an oracle', () => {
    const envelope = encryptSecret('secret', KEK, ctx);
    const wrongKek = (() => {
      try { decryptSecret(envelope, OTHER_KEK, ctx); return ''; } catch (e) { return (e as Error).message; }
    })();
    const wrongCtx = (() => {
      try { decryptSecret(envelope, KEK, { ownerId: 'x', purpose: 'y' }); return ''; } catch (e) { return (e as Error).message; }
    })();
    expect(wrongKek).toBe(wrongCtx);
  });

  it('handles unicode and empty strings', () => {
    for (const secret of ['', 'ключ', '🔐 token', 'a'.repeat(4096)]) {
      expect(decryptSecret(encryptSecret(secret, KEK, ctx), KEK, ctx)).toBe(secret);
    }
  });
});

describe('project tokens', () => {
  it('mints a prefixed, mode-tagged token', () => {
    expect(generateProjectToken('test')).toMatch(/^mdpay_test_[A-Za-z0-9_-]{40,}$/);
    expect(generateProjectToken('live')).toMatch(/^mdpay_live_[A-Za-z0-9_-]{40,}$/);
  });

  it('never repeats', () => {
    const seen = new Set(Array.from({ length: 200 }, () => generateProjectToken('test')));
    expect(seen.size).toBe(200);
  });

  it('hashes deterministically under one pepper and differently under another', () => {
    const token = generateProjectToken('test');
    expect(hashProjectToken(token, 'pepper-a')).toBe(hashProjectToken(token, 'pepper-a'));
    expect(hashProjectToken(token, 'pepper-a')).not.toBe(hashProjectToken(token, 'pepper-b'));
  });

  it('refuses to hash without a pepper, rather than silently weakening', () => {
    expect(() => hashProjectToken('t', '')).toThrow(/PEPPER/);
  });

  it('compares digests in constant time and rejects mismatched lengths', () => {
    const h = hashProjectToken('t', 'p');
    expect(tokenHashEquals(h, h)).toBe(true);
    expect(tokenHashEquals(h, hashProjectToken('u', 'p'))).toBe(false);
    expect(tokenHashEquals(h, 'abcd')).toBe(false);
    expect(tokenHashEquals('', '')).toBe(false);
  });
});

describe('payload signing', () => {
  const secret = generateRelaySecret();

  it('verifies a payload it signed', () => {
    const body = JSON.stringify({ lines: [{ productRef: 'p1', unitAmountMinor: 4999 }] });
    expect(verifyPayloadSignature(body, secret, signPayload(body, secret))).toBe(true);
  });

  it('rejects an altered payload — this is the amount-tampering guard', () => {
    const body = JSON.stringify({ lines: [{ productRef: 'p1', unitAmountMinor: 4999 }] });
    const sig = signPayload(body, secret);
    const tampered = JSON.stringify({ lines: [{ productRef: 'p1', unitAmountMinor: 1 }] });
    expect(verifyPayloadSignature(tampered, secret, sig)).toBe(false);
  });

  it('rejects a signature made with a different secret', () => {
    const body = 'x';
    expect(verifyPayloadSignature(body, secret, signPayload(body, generateRelaySecret()))).toBe(false);
  });

  it('is not vulnerable to length extension — appending changes the signature unpredictably', () => {
    // A naive H(secret || message) would let an attacker extend a signed message.
    // With HMAC the extended message simply fails.
    const body = 'a=1';
    const sig = signPayload(body, secret);
    expect(verifyPayloadSignature(body + '&b=2', secret, sig)).toBe(false);
  });
});
