// Signature verification is the front door for every dollar Dodo reports —
// these tests generate real HMAC signatures with node:crypto so they don't
// depend on a captured payload, and are self-contained.
//
// NOTE: whatever this suite asserts about encoding/format is only as good as
// the assumptions documented at the top of dodo-signature.util.ts. It proves
// internal consistency (sign with X, verify with X), not that Dodo actually
// signs with X — that is verification item V3 in
// DODO_PAYMENTS_INTEGRATION_PLAN.md §3, and requires a real captured webhook.

import { createHmac } from 'node:crypto';
import { describe, it, expect } from 'vitest';

import { buildSignedContent, verifyDodoSignature, type DodoWebhookHeaders } from './dodo-signature.util.js';

// Arbitrary but fixed base64 key material, with and without the documented
// `whsec_` prefix, so tests can exercise both forms.
const SECRET_BASE64 = 'dGVzdC1zZWNyZXQta2V5LWJ5dGVzLTEyMzQ1Ng==';
const SECRET_WITH_PREFIX = `whsec_${SECRET_BASE64}`;

function nowTimestamp(offsetSeconds = 0): string {
  return String(Math.floor(Date.now() / 1000) + offsetSeconds);
}

/** Signs exactly the way verifyDodoSignature expects, for test setup only. */
function sign(webhookId: string, timestamp: string, rawBody: Buffer, secret: string): string {
  const keyMaterial = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  const key = Buffer.from(keyMaterial, 'base64');
  const content = buildSignedContent(webhookId, timestamp, rawBody);
  return createHmac('sha256', key).update(content).digest('base64');
}

/** Flips the final character of a signature so it decodes to different bytes. */
function tamper(sig: string): string {
  const last = sig.at(-1)!;
  const swapped = last === 'A' ? 'B' : 'A';
  return sig.slice(0, -1) + swapped;
}

interface ValidFixtureOptions {
  webhookId?: string;
  timestamp?: string;
  body?: Buffer;
  secret?: string;
}

function makeValid(opts: ValidFixtureOptions = {}): { headers: DodoWebhookHeaders; body: Buffer; secret: string } {
  const webhookId = opts.webhookId ?? 'msg_test_123';
  const timestamp = opts.timestamp ?? nowTimestamp();
  const body = opts.body ?? Buffer.from(JSON.stringify({ type: 'payment.succeeded', data: { id: 'pay_1' } }));
  const secret = opts.secret ?? SECRET_WITH_PREFIX;
  const sig = sign(webhookId, timestamp, body, secret);

  return {
    headers: {
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${sig}`,
    },
    body,
    secret,
  };
}

describe('buildSignedContent', () => {
  it('joins webhook id, timestamp and raw body with dots, using the raw body text', () => {
    expect(buildSignedContent('msg_1', '1700000000', Buffer.from('{"a":1}'))).toBe('msg_1.1700000000.{"a":1}');
  });
});

describe('verifyDodoSignature', () => {
  it('passes for a valid signature', () => {
    const { headers, body, secret } = makeValid();
    expect(verifyDodoSignature(body, headers, secret)).toBe(true);
  });

  it('fails when the body is tampered with after signing', () => {
    const { headers, secret } = makeValid();
    const tamperedBody = Buffer.from(JSON.stringify({ type: 'payment.succeeded', data: { id: 'pay_1', amount: 999999 } }));
    expect(verifyDodoSignature(tamperedBody, headers, secret)).toBe(false);
  });

  it('fails when the signature itself is tampered with', () => {
    const { headers, body, secret } = makeValid();
    const originalSig = headers['webhook-signature']!.slice('v1,'.length);
    const tamperedHeaders: DodoWebhookHeaders = {
      ...headers,
      'webhook-signature': `v1,${tamper(originalSig)}`,
    };
    expect(verifyDodoSignature(body, tamperedHeaders, secret)).toBe(false);
  });

  it('fails when verified against the wrong secret', () => {
    const { headers, body } = makeValid();
    const wrongSecret = `whsec_${Buffer.from('a-totally-different-key').toString('base64')}`;
    expect(verifyDodoSignature(body, headers, wrongSecret)).toBe(false);
  });

  it('fails for a timestamp more than 300s in the past', () => {
    const staleTimestamp = nowTimestamp(-301);
    const { headers, body, secret } = makeValid({ timestamp: staleTimestamp });
    expect(verifyDodoSignature(body, headers, secret)).toBe(false);
  });

  it('fails for a timestamp more than 300s in the future', () => {
    const futureTimestamp = nowTimestamp(301);
    const { headers, body, secret } = makeValid({ timestamp: futureTimestamp });
    expect(verifyDodoSignature(body, headers, secret)).toBe(false);
  });

  it('passes at the edge of the tolerance window', () => {
    const { headers, body, secret } = makeValid({ timestamp: nowTimestamp(-299) });
    expect(verifyDodoSignature(body, headers, secret)).toBe(true);
  });

  it('fails when the timestamp header is non-numeric', () => {
    const { headers, body, secret } = makeValid();
    const badHeaders: DodoWebhookHeaders = { ...headers, 'webhook-timestamp': 'not-a-timestamp' };
    expect(verifyDodoSignature(body, badHeaders, secret)).toBe(false);
  });

  it('fails when the timestamp header has a numeric prefix but trailing garbage', () => {
    const { headers, body, secret } = makeValid();
    const badHeaders: DodoWebhookHeaders = { ...headers, 'webhook-timestamp': `${headers['webhook-timestamp']}abc` };
    expect(verifyDodoSignature(body, badHeaders, secret)).toBe(false);
  });

  it('fails when webhook-id is missing', () => {
    const { headers, body, secret } = makeValid();
    const incomplete: DodoWebhookHeaders = { ...headers };
    delete incomplete['webhook-id'];
    expect(verifyDodoSignature(body, incomplete, secret)).toBe(false);
  });

  it('fails when webhook-signature is missing', () => {
    const { headers, body, secret } = makeValid();
    const incomplete: DodoWebhookHeaders = { ...headers };
    delete incomplete['webhook-signature'];
    expect(verifyDodoSignature(body, incomplete, secret)).toBe(false);
  });

  it('fails when webhook-timestamp is missing', () => {
    const { headers, body, secret } = makeValid();
    const incomplete: DodoWebhookHeaders = { ...headers };
    delete incomplete['webhook-timestamp'];
    expect(verifyDodoSignature(body, incomplete, secret)).toBe(false);
  });

  it('fails when the signature header has no v1, entries (malformed list)', () => {
    const { headers, body, secret } = makeValid();
    const malformed: DodoWebhookHeaders = { ...headers, 'webhook-signature': 'v2,someothersignatureformat' };
    expect(verifyDodoSignature(body, malformed, secret)).toBe(false);
  });

  it('fails when the signature header is an empty string', () => {
    const { headers, body, secret } = makeValid();
    const malformed: DodoWebhookHeaders = { ...headers, 'webhook-signature': '' };
    expect(verifyDodoSignature(body, malformed, secret)).toBe(false);
  });

  it('passes when only the second of multiple signatures matches (key rotation)', () => {
    const webhookId = 'msg_rotate_1';
    const timestamp = nowTimestamp();
    const body = Buffer.from(JSON.stringify({ type: 'subscription.active', data: { id: 'sub_1' } }));
    const validSig = sign(webhookId, timestamp, body, SECRET_WITH_PREFIX);
    const bogusSig = Buffer.from('not-the-right-signature-bytes').toString('base64');

    const headers: DodoWebhookHeaders = {
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      // Old key's signature first, current key's signature second — exactly
      // the shape a rotating-secret dashboard would produce.
      'webhook-signature': `v1,${bogusSig} v1,${validSig}`,
    };

    expect(verifyDodoSignature(body, headers, SECRET_WITH_PREFIX)).toBe(true);
  });

  it('fails when none of multiple signatures match', () => {
    const webhookId = 'msg_rotate_2';
    const timestamp = nowTimestamp();
    const body = Buffer.from(JSON.stringify({ type: 'subscription.active', data: { id: 'sub_2' } }));
    const bogus1 = Buffer.from('wrong-one').toString('base64');
    const bogus2 = Buffer.from('wrong-two').toString('base64');

    const headers: DodoWebhookHeaders = {
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${bogus1} v1,${bogus2}`,
    };

    expect(verifyDodoSignature(body, headers, SECRET_WITH_PREFIX)).toBe(false);
  });

  it('accepts the secret supplied WITH the whsec_ prefix', () => {
    const { headers, body } = makeValid({ secret: SECRET_WITH_PREFIX });
    expect(verifyDodoSignature(body, headers, SECRET_WITH_PREFIX)).toBe(true);
  });

  it('accepts the secret supplied WITHOUT the whsec_ prefix', () => {
    // Sign with the prefixed form (as Dodo's dashboard would distribute it),
    // then verify by passing the bare base64 secret — resolveHmacKey must
    // treat both forms identically.
    const webhookId = 'msg_no_prefix';
    const timestamp = nowTimestamp();
    const body = Buffer.from(JSON.stringify({ type: 'payment.succeeded', data: { id: 'pay_2' } }));
    const sig = sign(webhookId, timestamp, body, SECRET_WITH_PREFIX);
    const headers: DodoWebhookHeaders = {
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${sig}`,
    };

    expect(verifyDodoSignature(body, headers, SECRET_BASE64)).toBe(true);
  });

  it('handles an empty body without throwing, and verifies it correctly', () => {
    const webhookId = 'msg_empty_body';
    const timestamp = nowTimestamp();
    const body = Buffer.alloc(0);
    const sig = sign(webhookId, timestamp, body, SECRET_WITH_PREFIX);
    const headers: DodoWebhookHeaders = {
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${sig}`,
    };

    expect(() => verifyDodoSignature(body, headers, SECRET_WITH_PREFIX)).not.toThrow();
    expect(verifyDodoSignature(body, headers, SECRET_WITH_PREFIX)).toBe(true);
  });

  it('fails closed when no secret is available (undefined and no env var)', () => {
    const { headers, body } = makeValid();
    const originalEnv = process.env['DODO_PAYMENTS_WEBHOOK_KEY'];
    delete process.env['DODO_PAYMENTS_WEBHOOK_KEY'];
    try {
      expect(verifyDodoSignature(body, headers, undefined)).toBe(false);
    } finally {
      if (originalEnv !== undefined) process.env['DODO_PAYMENTS_WEBHOOK_KEY'] = originalEnv;
    }
  });

  it('never throws even with garbage inputs', () => {
    const garbageHeaders: DodoWebhookHeaders = {
      'webhook-id': '',
      'webhook-signature': 'v1,%%%not-base64%%%',
      'webhook-timestamp': '99999999999999999999999999',
    };
    expect(() => verifyDodoSignature(Buffer.from('irrelevant'), garbageHeaders, SECRET_WITH_PREFIX)).not.toThrow();
  });
});
