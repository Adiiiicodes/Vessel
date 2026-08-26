import {
  randomBytes,
  scrypt as _scrypt,
  timingSafeEqual,
  createHmac,
} from 'node:crypto';
import { promisify } from 'node:util';

/**
 * Auth helpers for a mobile API — password hashing + a signed **Bearer token**,
 * built entirely on Node's built-in `crypto` (NO extra dependencies, no JWT lib).
 *
 * Mobile clients don't use cookies; they send `Authorization: Bearer <token>`.
 * Issue a token on register/login with `createToken(userId)`, return it in the
 * JSON response, and verify it on protected routes with
 * `verifyToken(bearerFromHeader(req.headers.authorization))`.
 *
 * Setup: set a strong AUTH_SECRET (injected at preview boot). It is read lazily,
 * so the server boots fine before it exists.
 */

const scrypt = promisify(_scrypt) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
) => Promise<Buffer>;

const SCRYPT_KEYLEN = 64;

export const TOKEN_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 days

export interface TokenPayload {
  /** Subject — the user id (stringified). */
  sub: string;
  /** Issued-at, unix seconds. */
  iat: number;
  /** Expiry, unix seconds. */
  exp: number;
}

// ── Password hashing (scrypt) ──────────────────────────────────────────────

/** Hash a plaintext password → `scrypt:<saltHex>:<hashHex>` (safe to store in a text column). */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password.normalize('NFKC'), salt, SCRYPT_KEYLEN);
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`;
}

/** Verify a plaintext password against a stored hash. Constant-time; never throws. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (salt.length === 0 || expected.length < 16 || expected.length > 256) return false;
  const derived = await scrypt(password.normalize('NFKC'), salt, expected.length);
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

// ── Bearer token (HMAC-signed) ─────────────────────────────────────────────

function getSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error('AUTH_SECRET is not set (or too short). It is injected at preview boot.');
  }
  return secret;
}

function sign(body: string): string {
  return createHmac('sha256', getSecret()).update(body).digest('base64url');
}

/** Build a signed token: `<base64url(payload)>.<base64url(hmac)>`. */
export function createToken(userId: string, maxAgeSeconds = TOKEN_MAX_AGE_SECONDS): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: TokenPayload = { sub: userId, iat: now, exp: now + maxAgeSeconds };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

/** Verify a token's signature + expiry. Returns the payload, or null if invalid. */
export function verifyToken(token: string | undefined | null): TokenPayload | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = Buffer.from(sign(body), 'base64url');
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
    if (typeof payload.sub !== 'string' || typeof payload.exp !== 'number') return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Extract the raw token from an `Authorization: Bearer <token>` header. */
export function bearerFromHeader(header: string | undefined | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : null;
}
