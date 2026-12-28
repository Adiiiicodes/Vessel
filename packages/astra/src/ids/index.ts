// Monotonic, host-compatible ids: `<prefix>_` + 12 hex (6 bytes of `ms * 0x1000 + counter`,
// bit-inverted for descending ids) + 14 base62 random chars. Layout matches the former harness's ids
// and the host's `createEngineMessageId` (src/services/project/prompt-queue.ts); message and part ids
// are compared as plain strings by the loop, so ascending order must equal creation order.
import { randomBytes } from 'node:crypto';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const MASK_48 = 0xffffffffffffn;
const COUNTER_LIMIT = 0xfff;

export type IdPrefix = 'ses' | 'msg' | 'prt' | 'per' | 'que' | 'evt' | 'tool';

// One clock/counter shared by every prefix and direction, like the old harness.
let lastTimestamp = 0;
let counter = 0;

function create(prefix: IdPrefix, descending: boolean, now: number): string {
  // Never let a backwards clock step break ordering; 4096 ids in one ms spill into the next ms.
  let timestamp = Math.max(now, lastTimestamp);
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp;
    counter = 0;
  }
  if (counter >= COUNTER_LIMIT) {
    timestamp += 1;
    lastTimestamp = timestamp;
    counter = 0;
  }
  counter += 1;

  const value = (BigInt(timestamp) * 0x1000n + BigInt(counter)) & MASK_48;
  const time = (descending ? ~value & MASK_48 : value).toString(16).padStart(12, '0');
  let suffix = '';
  for (const byte of randomBytes(14)) suffix += BASE62[byte % 62];
  return `${prefix}_${time}${suffix}`;
}

/** Lexically increasing in creation order (messages, parts, permissions, questions, events). */
export function ascending(prefix: IdPrefix, now: number = Date.now()): string {
  return create(prefix, false, now);
}

/** Lexically decreasing in creation order (sessions list newest first). */
export function descending(prefix: IdPrefix, now: number = Date.now()): string {
  return create(prefix, true, now);
}

export const newSessionId = (): string => descending('ses');
export const newMessageId = (): string => ascending('msg');
export const newPartId = (): string => ascending('prt');
export const newPermissionId = (): string => ascending('per');
export const newQuestionId = (): string => ascending('que');
export const newEventId = (): string => ascending('evt');
export const newToolOutputId = (): string => ascending('tool');

/** Shape check shared by routes: ids carry their prefix, host ids for `messageID` use the same shape. */
export function hasPrefix(id: string, prefix: IdPrefix): boolean {
  return id.startsWith(prefix);
}
