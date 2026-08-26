import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  randomBytes,
  scrypt as _scrypt,
  timingSafeEqual,
  createHmac,
} from 'node:crypto';
import { promisify } from 'node:util';

/**
 * Auth scaffold — password hashing + a signed, httpOnly session cookie, built
 * entirely on Node's built-in `crypto` (NO extra dependencies, no JWT library).
 *
 * This file is DELIBERATELY schema-agnostic: it never imports your DB or a users
 * table, so it compiles in every app whether or not you add auth. When you DO
 * need auth, add a users table + register/login/logout server actions and call
 * these helpers from them (see the "Authentication" section in AGENTS.md for the
 * full, copy-pasteable recipe).
 *
 * SERVER-ONLY. It imports `next/headers` and `node:crypto`, so importing it from
 * a Client Component fails the build — that's intentional. Call it only from
 * Server Actions, Route Handlers, and Server Components.
 *
 * Setup: set a strong AUTH_SECRET in .env.local (runtime env), e.g.
 *   AUTH_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
 * It is read lazily (only when a session is signed/verified), so `next build`
 * never needs it.
 */

const scrypt = promisify(_scrypt) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
) => Promise<Buffer>;

const SCRYPT_KEYLEN = 64;

export const SESSION_COOKIE = 'session';
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 days

export interface SessionPayload {
  /** Subject — the user id (stringified). */
  sub: string;
  /** Issued-at, unix seconds. */
  iat: number;
  /** Expiry, unix seconds. */
  exp: number;
}

// ── Password hashing (scrypt) ──────────────────────────────────────────────

/**
 * Hash a plaintext password. Returns an opaque string safe to store in a `text`
 * column: `scrypt:<saltHex>:<hashHex>` (the random salt is embedded).
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password.normalize('NFKC'), salt, SCRYPT_KEYLEN);
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`;
}

/**
 * Verify a plaintext password against a stored `hashPassword(...)` value. Uses a
 * constant-time comparison and never throws on malformed input (returns false).
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (salt.length === 0 || expected.length < 16 || expected.length > 256) return false;
  const derived = await scrypt(password.normalize('NFKC'), salt, expected.length);
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

// ── Session token (HMAC-signed) ────────────────────────────────────────────

function getSessionSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error(
      'AUTH_SECRET is not set (or is too short). Add a strong random value to ' +
        '.env.local, e.g. generate one with: ' +
        "node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
    );
  }
  return secret;
}

function sign(body: string): string {
  return createHmac('sha256', getSessionSecret()).update(body).digest('base64url');
}

/** Build a signed session token: `<base64url(payload)>.<base64url(hmac)>`. */
export function createSessionToken(
  userId: string,
  maxAgeSeconds = SESSION_MAX_AGE_SECONDS,
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = { sub: userId, iat: now, exp: now + maxAgeSeconds };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

/** Verify a token's signature + expiry. Returns the payload, or null if invalid. */
export function verifySessionToken(token: string | undefined | null): SessionPayload | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = Buffer.from(sign(body), 'base64url');
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionPayload;
    if (typeof payload.sub !== 'string' || typeof payload.exp !== 'number') return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// ── Session cookie ─────────────────────────────────────────────────────────
// createSession/destroySession WRITE the cookie, so they may only be called from
// a Server Action or Route Handler. getSession/requireSession only READ, so they
// also work in a Server Component / layout.

/** Sign the user in: sets the signed, httpOnly session cookie. Server Action / Route Handler only. */
export function createSession(userId: string, maxAgeSeconds = SESSION_MAX_AGE_SECONDS): void {
  cookies().set(SESSION_COOKIE, createSessionToken(userId, maxAgeSeconds), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeSeconds,
  });
}

/** Read + verify the current session. Returns the payload, or null if signed out. */
export function getSession(): SessionPayload | null {
  return verifySessionToken(cookies().get(SESSION_COOKIE)?.value);
}

/** Sign the user out: clears the session cookie. Server Action / Route Handler only. */
export function destroySession(): void {
  cookies().delete(SESSION_COOKIE);
}

/**
 * Route protection: return the session, or `redirect(...)` to the login page when
 * there is none. Call at the top of a protected Server Component / layout, e.g.
 *   const session = requireSession(); // guarantees a logged-in user below.
 */
export function requireSession(redirectTo = '/login'): SessionPayload {
  const session = getSession();
  if (!session) redirect(redirectTo);
  return session;
}
