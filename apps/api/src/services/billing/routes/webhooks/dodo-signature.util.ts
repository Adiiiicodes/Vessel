// Dodo Payments — Standard Webhooks (https://standardwebhooks.com/) signature verification.
//
// ============================================================================
// !!! THREE DETAILS BELOW ARE LOAD-BEARING AND UNVERIFIED AGAINST A REAL DODO
//     WEBHOOK !!!  Read this before touching this file.
//
// This is a hand-rolled implementation, built from the Standard Webhooks spec
// and DODO_PAYMENTS_INTEGRATION_PLAN.md §2.4 / §16 (Appendix A) — not from a
// captured payload. Getting any one of the following wrong makes verification
// fail for 100% of Dodo webhooks. Because the route responds 401 on a bad
// signature, Dodo simply retries on its normal ladder (immediate, 5s, 5m,
// 30m, 2h, 5h, 10h, 10h — ~28h total) and then gives up SILENTLY. There is no
// alerting wired up for that path today, so a wrong assumption here can sit
// unnoticed until a customer reports "I paid and nothing happened."
//
//   1. `whsec_` prefix strip — the secret is distributed as `whsec_<base64>`;
//      this code assumes the prefix must be stripped before the remainder is
//      base64-decoded into the HMAC key (see `resolveHmacKey` below).
//   2. Base64 digest, NOT hex — the Stripe and Razorpay verifiers elsewhere in
//      this repo both hex-encode. This code assumes Dodo (per the Standard
//      Webhooks spec, unlike Stripe/Razorpay) base64-encodes instead.
//   3. Space-delimited `v1,<sig>` list — this code assumes `webhook-signature`
//      looks like `v1,<base64sig> v1,<base64sig2>` (space between entries,
//      comma inside each entry) rather than Stripe's comma-delimited
//      `t=...,v1=...` shape.
//
// All three MUST be confirmed against a real captured Dodo test-mode webhook
// before this is trusted with money — tracked as verification item **V3** in
// DODO_PAYMENTS_INTEGRATION_PLAN.md §3. The plan's own recommendation (§7.3,
// §16) is to replace this file with the `standardwebhooks` npm package — the
// spec's reference implementation — once it has been proven equivalent to
// this file against a real payload.
// ============================================================================

import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The three Standard Webhooks headers Dodo sends on every delivery. All
 * optional here because Fastify hands us `string | undefined` per header and
 * a missing header must fail verification, not throw a type error.
 */
export interface DodoWebhookHeaders {
  'webhook-id'?: string;
  'webhook-signature'?: string;
  'webhook-timestamp'?: string;
}

// ±5 minutes — same tolerance the existing Stripe verifier uses
// (stripe.webhook.routes.ts), so a captured/replayed request can't be
// resubmitted long after the fact.
const TIMESTAMP_TOLERANCE_SECONDS = 300;

const SIGNATURE_LIST_PREFIX = 'v1,';
const SECRET_PREFIX = 'whsec_';

/**
 * Reproduces the exact string Dodo signs, so tests (and future live-debugging
 * against a captured webhook) can recompute it independently of
 * `verifyDodoSignature`.
 *
 * Standard Webhooks signs `${webhook-id}.${webhook-timestamp}.${rawBody}` —
 * note this is the raw body as sent on the wire, not a re-serialized/parsed
 * version of it, which is why every caller must plumb through the exact
 * Buffer Fastify received.
 */
export function buildSignedContent(webhookId: string, timestamp: string, rawBody: Buffer): string {
  return `${webhookId}.${timestamp}.${rawBody.toString()}`;
}

/**
 * Verifies a Dodo Payments webhook against the Standard Webhooks scheme.
 *
 * Never throws — any failure (missing secret, missing/malformed headers,
 * bad timestamp, bad signature, or an unexpected exception) resolves to
 * `false` so the caller can uniformly respond 401.
 */
export function verifyDodoSignature(
  rawBody: Buffer,
  headers: DodoWebhookHeaders,
  secret?: string,
): boolean {
  // Fall back to the env var directly (mirrors the plan's Appendix A
  // reference) rather than reading a typed config object — this file is
  // intentionally self-contained and does not assume any particular config
  // shape exists yet.
  const resolvedSecret = secret ?? process.env['DODO_PAYMENTS_WEBHOOK_KEY'];
  if (!resolvedSecret) return false;

  const webhookId = headers['webhook-id'];
  const signatureHeader = headers['webhook-signature'];
  const timestampHeader = headers['webhook-timestamp'];
  if (!webhookId || !signatureHeader || !timestampHeader) return false;

  // Reject anything that isn't purely digits outright. `parseInt` would
  // silently accept "123abc" as 123 — this check exists precisely to catch
  // that class of malformed input rather than let it slip through as valid.
  if (!/^\d+$/.test(timestampHeader)) return false;

  try {
    const timestampSeconds = Number(timestampHeader);
    if (Math.abs(Date.now() / 1000 - timestampSeconds) > TIMESTAMP_TOLERANCE_SECONDS) {
      return false;
    }

    const key = resolveHmacKey(resolvedSecret);
    const signedContent = buildSignedContent(webhookId, timestampHeader, rawBody);

    // UNVERIFIED point 2 (see file header): base64, not hex.
    const expected = createHmac('sha256', key).update(signedContent).digest('base64');
    // Compare the base64 *text* directly (not the decoded bytes) — this is
    // what the plan's Appendix A reference does, and it's equivalent as long
    // as both sides produce canonical base64 for the same underlying bytes.
    const expectedBuf = Buffer.from(expected);

    // UNVERIFIED point 3 (see file header): space-delimited `v1,<sig>` list —
    // supports key rotation, where any one matching entry is a pass.
    const candidates = signatureHeader
      .split(' ')
      .filter((entry) => entry.startsWith(SIGNATURE_LIST_PREFIX))
      .map((entry) => entry.slice(SIGNATURE_LIST_PREFIX.length));

    return candidates.some((sig) => {
      const candidateBuf = Buffer.from(sig);
      // Guard the length check BEFORE timingSafeEqual — it throws on
      // mismatched buffer lengths instead of returning false.
      if (candidateBuf.length !== expectedBuf.length) return false;
      return timingSafeEqual(candidateBuf as unknown as Uint8Array, expectedBuf as unknown as Uint8Array);
    });
  } catch {
    return false;
  }
}

/**
 * UNVERIFIED point 1 (see file header): strip the `whsec_` prefix if present,
 * then base64-decode the remainder into the raw HMAC key bytes.
 *
 * Tolerates the secret being supplied WITH or WITHOUT the prefix — whichever
 * way `DODO_PAYMENTS_WEBHOOK_KEY` ends up populated (a straight dashboard
 * copy-paste keeps the prefix; some future config-normalisation step might
 * strip it before it reaches this code) — so a difference in how the secret
 * is stored doesn't silently break every webhook.
 */
function resolveHmacKey(secret: string): Buffer {
  const keyMaterial = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  return Buffer.from(keyMaterial, 'base64');
}
