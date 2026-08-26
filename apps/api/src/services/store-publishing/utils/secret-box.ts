// AES-256-GCM secret box for store credentials and signing keystores.
//
// Same algorithm, same `iv:authTag:ciphertext` hex wire format, and the same
// 32-byte base64 key convention the GitHub/Figma/Vercel integrations already use
// (services/github/github.service.ts). Extracted here rather than copy-pasted a
// fourth time because this one guards a signing key: losing or corrupting it costs
// the user a multi-day, Owner-only "upload key reset" with Google.
//
// Two deliberate differences from the GitHub helper:
//   1. Binary-safe — a keystore is bytes, not UTF-8, so encryptBytes/decryptBytes
//      exist alongside the string forms.
//   2. Loud failures — a bad key or tampered ciphertext throws a typed AppError
//      instead of a raw node:crypto error, so a mis-set env var is diagnosable.

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { AppError } from '@vessel/shared';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // GCM standard nonce length
const KEY_BYTES = 32; // AES-256

/**
 * Decode and validate a base64 key. A wrong-length key is a configuration error
 * that must fail at the call site with a clear message, not deep inside crypto.
 */
function decodeKey(keyBase64: string, purpose: string): Buffer {
  if (!keyBase64) {
    throw new AppError(
      `Store publishing is misconfigured: no encryption key for ${purpose}. ` +
        `Set STORE_SIGNING_ENCRYPTION_KEY / STORE_CREDENTIALS_ENCRYPTION_KEY ` +
        `(generate with: openssl rand -base64 32).`,
      { code: 'STORE_ENCRYPTION_KEY_MISSING', statusCode: 503 },
    );
  }
  const key = Buffer.from(keyBase64, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new AppError(
      `Store publishing is misconfigured: the ${purpose} encryption key must be ` +
        `${KEY_BYTES} bytes base64-encoded (got ${key.length}). ` +
        `Generate with: openssl rand -base64 32`,
      { code: 'STORE_ENCRYPTION_KEY_INVALID', statusCode: 503 },
    );
  }
  return key;
}

/** Encrypt raw bytes. Returns `iv:authTag:ciphertext`, all hex. */
export function encryptBytes(plaintext: Buffer, keyBase64: string, purpose = 'store'): string {
  const key = decodeKey(keyBase64, purpose);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/** Decrypt to raw bytes. Throws a typed error on a bad key or tampered payload. */
export function decryptBytes(payload: string, keyBase64: string, purpose = 'store'): Buffer {
  const key = decodeKey(keyBase64, purpose);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new AppError('Stored secret is malformed', {
      code: 'STORE_SECRET_MALFORMED',
      statusCode: 500,
    });
  }
  const [ivHex, authTagHex, dataHex] = parts as [string, string, string];
  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
  } catch {
    // GCM auth failure means wrong key OR tampering — never distinguish the two
    // to the caller, and never log the ciphertext.
    throw new AppError(
      'Stored secret could not be decrypted (wrong encryption key, or the value was altered)',
      { code: 'STORE_SECRET_UNDECRYPTABLE', statusCode: 500 },
    );
  }
}

/** Encrypt a UTF-8 string (service-account JSON, keystore password). */
export function encryptString(plaintext: string, keyBase64: string, purpose = 'store'): string {
  return encryptBytes(Buffer.from(plaintext, 'utf-8'), keyBase64, purpose);
}

/** Decrypt back to a UTF-8 string. */
export function decryptString(payload: string, keyBase64: string, purpose = 'store'): string {
  return decryptBytes(payload, keyBase64, purpose).toString('utf-8');
}

/**
 * A cryptographically strong password for a generated keystore. Base64url so it
 * survives being passed as a Gradle `-P` property and a `keytool` argument without
 * quoting hazards.
 */
export function generateKeystorePassword(): string {
  return randomBytes(24).toString('base64url');
}
