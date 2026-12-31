import { randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * A credential for `fastify.inject` calls this process makes ON BEHALF OF a user it
 * already authenticated, when the user's own Bearer may have expired by then (the
 * brief's first turn is injected after a boot that can take minutes, and access
 * tokens last an hour). Random per process, held only in memory, never sent over
 * the network: `inject` does not leave the process, so nothing outside can know it.
 */
const INJECT_SECRET = randomBytes(32).toString('hex');
export const INJECT_HEADER = 'x-vessel-inject';
export const INJECT_USER_HEADER = 'x-vessel-inject-user';

/** Headers that make an in-process `inject` authenticate as `userId`. */
export function injectAsUser(userId: string): Record<string, string> {
  return { [INJECT_HEADER]: INJECT_SECRET, [INJECT_USER_HEADER]: userId };
}

export function isInjectCredential(value: string | string[] | undefined): boolean {
  if (typeof value !== 'string' || value.length !== INJECT_SECRET.length) return false;
  return timingSafeEqual(Buffer.from(value), Buffer.from(INJECT_SECRET));
}
