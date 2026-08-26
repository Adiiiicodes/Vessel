// Redis cache + per-user rate limit for the wallet-check prompt classifier
// (BACKEND.md entry 20). Defense-in-depth: the primary fix is FE debouncing
// (UX-AUDIT P1-15) — this guards the backend so one user typing (or a bug
// resending the same prompt) can't fan out into dozens of paid Gemini Flash
// calls. Redis is optional (mirrors the rest of BillingService's construction
// pattern) — when absent (e.g. most unit tests), both helpers are no-ops and
// the classifier is called exactly like before this entry existed.

import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { ClassifierResult } from './prompt-classifier.util.js';

const CACHE_TTL_SECONDS = 10 * 60;
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_CALLS = 10;

function normalizePrompt(prompt: string): string {
  return prompt.trim().replace(/\s+/g, ' ');
}

function cacheKey(userId: string, prompt: string): string {
  const hash = createHash('sha256').update(normalizePrompt(prompt)).digest('hex');
  return `billing:classify:${userId}:${hash}`;
}

function rateLimitKey(userId: string): string {
  return `billing:classify:ratelimit:${userId}`;
}

/** Returns the cached classifier result for this (userId, prompt) pair, or null on a miss/no redis. */
export async function getCachedClassifierResult(
  redis: Redis | undefined,
  userId: string,
  prompt: string,
): Promise<ClassifierResult | null> {
  if (!redis) return null;
  try {
    const raw = await redis.get(cacheKey(userId, prompt));
    if (!raw) return null;
    return JSON.parse(raw) as ClassifierResult;
  } catch {
    // A corrupt cache entry or a Redis hiccup must not block the estimate —
    // just re-classify as if it were a miss.
    return null;
  }
}

/** Caches a fresh classifier result for ~10 minutes. Best-effort — never throws. */
export async function setCachedClassifierResult(
  redis: Redis | undefined,
  userId: string,
  prompt: string,
  result: ClassifierResult,
): Promise<void> {
  if (!redis) return;
  try {
    await redis.set(cacheKey(userId, prompt), JSON.stringify(result), 'EX', CACHE_TTL_SECONDS);
  } catch {
    // Best-effort — a failed cache write just means the next identical
    // prompt re-classifies instead of hitting the cache.
  }
}

/**
 * Per-user rate limit on classifier calls (fresh, i.e. cache-miss calls only)
 * — up to RATE_LIMIT_MAX_CALLS per rolling RATE_LIMIT_WINDOW_SECONDS window.
 * Returns true when the caller may proceed to call the classifier; false when
 * the limit is exceeded (caller falls back to historical/constant estimate,
 * never an error — see estimateAndCheckWallet). No redis → always allowed
 * (matches pre-entry-20 behavior).
 */
export async function allowClassifierCall(
  redis: Redis | undefined,
  userId: string,
): Promise<boolean> {
  if (!redis) return true;
  try {
    const key = rateLimitKey(userId);
    const count = await redis.incr(key);
    // ponytail: INCR+EXPIRE isn't atomic — a crash/redis hiccup between the
    // two (or `count === 1` firing exactly once per window) could otherwise
    // strand this key with no TTL forever. Self-heal on every call: no TTL
    // found (-1) → set one. Upgrade to SET NX EX if throughput ever makes the
    // extra TTL round-trip matter.
    if ((await redis.ttl(key)) === -1) {
      await redis.expire(key, RATE_LIMIT_WINDOW_SECONDS);
    }
    return count <= RATE_LIMIT_MAX_CALLS;
  } catch {
    // Redis hiccup on the rate-limit check itself — fail open (allow the
    // call) rather than degrading every estimate to fallback on a blip.
    return true;
  }
}
