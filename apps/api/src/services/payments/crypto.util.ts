// Credential protection for app payments.
//
// Two different jobs, deliberately solved two different ways:
//
//   Merchant OAuth tokens and per-project relay secrets are ENVELOPE-ENCRYPTED.
//   We have to hand these back out, so they must be reversible.
//
//   Broker project tokens are HASHED. We only ever verify a presented token, so
//   being able to read one back would be a liability with no upside.
//
// Envelope encryption rather than encrypting straight under one key: a fresh
// data key per secret bounds the blast radius of a single leaked row, and
// destroying that wrapped data key crypto-shreds exactly one credential — which
// is also the cheapest correct answer to an erasure request.
//
// The AAD binds each ciphertext to the tenant and purpose it was created for, so
// a row lifted from one project cannot be replayed into another's context: the
// authentication tag fails rather than yielding someone else's token.

import {
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  timingSafeEqual,
} from 'node:crypto';

const ENVELOPE_VERSION = 'v1';
const KEY_BYTES = 32; // AES-256
const IV_BYTES = 12; // GCM standard nonce length
const TOKEN_BYTES = 32;

export class PaymentCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentCryptoError';
  }
}

/** What a ciphertext is bound to. Any mismatch at decrypt time fails the tag. */
export interface SecretContext {
  /** Project or connected-account id — whichever owns the secret. */
  ownerId: string;
  /** e.g. 'razorpay_oauth_token', 'relay_secret'. */
  purpose: string;
}

function aadFor(ctx: SecretContext): Buffer {
  return Buffer.from(`${ENVELOPE_VERSION}|${ctx.ownerId}|${ctx.purpose}`, 'utf8');
}

function loadKek(kekBase64: string): Buffer {
  const kek = Buffer.from(kekBase64, 'base64');
  if (kek.length !== KEY_BYTES) {
    throw new PaymentCryptoError(
      `PAYMENTS_KEK must decode to ${KEY_BYTES} bytes, got ${kek.length}. ` +
        'Generate one with: openssl rand -base64 32',
    );
  }
  return kek;
}

/**
 * Encrypt a secret under a fresh data key, itself wrapped by the KEK.
 *
 * Returns a single self-describing string:
 *   v1.<wrapIv>.<wrapTag>.<wrappedDek>.<dataIv>.<dataTag>.<ciphertext>
 * all base64url, so it is safe in a URL, a log line or a JSON body without
 * further escaping, and the version prefix leaves room to rotate the scheme.
 */
export function encryptSecret(plaintext: string, kekBase64: string, ctx: SecretContext): string {
  const kek = loadKek(kekBase64);
  const aad = aadFor(ctx);

  const dek = randomBytes(KEY_BYTES);
  const dataIv = randomBytes(IV_BYTES);
  const dataCipher = createCipheriv('aes-256-gcm', dek as unknown as Uint8Array, dataIv as unknown as Uint8Array);
  dataCipher.setAAD(aad as unknown as Uint8Array);
  const ciphertext = Buffer.concat([
    dataCipher.update(plaintext, 'utf8') as unknown as Uint8Array,
    dataCipher.final() as unknown as Uint8Array,
  ]);
  const dataTag = dataCipher.getAuthTag();

  const wrapIv = randomBytes(IV_BYTES);
  const wrapCipher = createCipheriv('aes-256-gcm', kek as unknown as Uint8Array, wrapIv as unknown as Uint8Array);
  wrapCipher.setAAD(aad as unknown as Uint8Array);
  const wrappedDek = Buffer.concat([
    wrapCipher.update(dek as unknown as Uint8Array) as unknown as Uint8Array,
    wrapCipher.final() as unknown as Uint8Array,
  ]);
  const wrapTag = wrapCipher.getAuthTag();

  // The plaintext data key must not outlive this function.
  dek.fill(0);

  return [
    ENVELOPE_VERSION,
    wrapIv.toString('base64url'),
    wrapTag.toString('base64url'),
    wrappedDek.toString('base64url'),
    dataIv.toString('base64url'),
    dataTag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

/**
 * Reverse `encryptSecret`.
 *
 * Throws on ANY tampering — a modified ciphertext, a swapped data key, or a
 * context that does not match the one it was sealed with. There is no partial
 * success and no way to fall back to unauthenticated decryption.
 */
export function decryptSecret(envelope: string, kekBase64: string, ctx: SecretContext): string {
  const kek = loadKek(kekBase64);
  const aad = aadFor(ctx);

  const parts = envelope.split('.');
  if (parts.length !== 7 || parts[0] !== ENVELOPE_VERSION) {
    throw new PaymentCryptoError('Malformed secret envelope');
  }
  const [, wrapIvB64, wrapTagB64, wrappedDekB64, dataIvB64, dataTagB64, ciphertextB64] = parts as [
    string, string, string, string, string, string, string,
  ];

  try {
    const wrapDecipher = createDecipheriv(
      'aes-256-gcm',
      kek as unknown as Uint8Array,
      Buffer.from(wrapIvB64, 'base64url') as unknown as Uint8Array,
    );
    wrapDecipher.setAAD(aad as unknown as Uint8Array);
    wrapDecipher.setAuthTag(Buffer.from(wrapTagB64, 'base64url') as unknown as Uint8Array);
    const dek = Buffer.concat([
      wrapDecipher.update(Buffer.from(wrappedDekB64, 'base64url') as unknown as Uint8Array) as unknown as Uint8Array,
      wrapDecipher.final() as unknown as Uint8Array,
    ]);

    const dataDecipher = createDecipheriv(
      'aes-256-gcm',
      dek as unknown as Uint8Array,
      Buffer.from(dataIvB64, 'base64url') as unknown as Uint8Array,
    );
    dataDecipher.setAAD(aad as unknown as Uint8Array);
    dataDecipher.setAuthTag(Buffer.from(dataTagB64, 'base64url') as unknown as Uint8Array);
    const plaintext = Buffer.concat([
      dataDecipher.update(Buffer.from(ciphertextB64, 'base64url') as unknown as Uint8Array) as unknown as Uint8Array,
      dataDecipher.final() as unknown as Uint8Array,
    ]).toString('utf8');

    dek.fill(0);
    return plaintext;
  } catch {
    // Never echo the underlying error: distinguishing "bad tag" from "bad
    // padding" from "wrong key" is a useful oracle to anyone probing for a valid
    // envelope. One opaque failure for every cause.
    throw new PaymentCryptoError('Secret envelope failed authentication');
  }
}

// ─── Broker project tokens ───────────────────────────────────────────────────

/**
 * A token a generated app presents to the broker.
 *
 * Prefixed so it is instantly recognisable in a log or a support ticket, and so
 * the secret scanner has something to match on if one ever reaches a repo.
 */
export function generateProjectToken(mode: 'test' | 'live'): string {
  return `mdpay_${mode}_${randomBytes(TOKEN_BYTES).toString('base64url')}`;
}

/**
 * Peppered SHA-256 of a project token.
 *
 * The pepper lives in the environment, not the database, so a dump of
 * `project_payment_tokens` alone does not let an attacker verify guessed tokens
 * offline. Deliberately a fast hash rather than a KDF: the input is 32 bytes of
 * CSPRNG output, so there is nothing to brute-force, and this runs on the hot
 * path of every broker call.
 */
export function hashProjectToken(token: string, pepper: string): string {
  if (pepper === '') {
    throw new PaymentCryptoError('PAYMENTS_BROKER_TOKEN_PEPPER is not configured');
  }
  return createHash('sha256').update(`${pepper}|${token}`, 'utf8').digest('hex');
}

/** Constant-time comparison of two hex digests. */
export function tokenHashEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA as unknown as Uint8Array, bufB as unknown as Uint8Array);
}

/** Per-project secret the app signs its broker payloads with and verifies relay deliveries against. */
export function generateRelaySecret(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

/**
 * HMAC used in both directions between the platform and a generated app: the app
 * signs its priced line items, the relay signs its deliveries.
 *
 * Shared so the two sides cannot drift into different canonicalisations — the
 * classic way a signature scheme silently starts accepting nothing.
 *
 * HMAC rather than a hash of secret-then-message: SHA-256 is a Merkle-Damgard
 * construction, so H(secret || message) lets an attacker who has one valid
 * signature append to the message and forge a signature for the result without
 * knowing the secret.
 */
export function signPayload(rawBody: string, relaySecret: string): string {
  return createHmac('sha256', relaySecret).update(rawBody, 'utf8').digest('hex');
}

export function verifyPayloadSignature(
  rawBody: string,
  relaySecret: string,
  presented: string,
): boolean {
  return tokenHashEquals(signPayload(rawBody, relaySecret), presented);
}
