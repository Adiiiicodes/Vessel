// workspace-turn-lease.ts — one agent turn per workspace at a time.
//
// THE BUG THIS CLOSES. `POST /threads/:id/turns` minted a run and started a
// driver on every call, with nothing between two of them. Two threads of one
// workspace, the same thread in two tabs, or a client retry racing the request
// it gave up on each got their own run — and one container, one working tree
// and one agent process between them. Two drivers then edit the same files
// under each other, and on the SAME thread they prompt one session and each
// tails the other's events as its own. Nothing was deliberate about that: the
// driver has no notion of joining a busy session, so the lease refuses the
// same thread as firmly as a different one.
//
// A LEASE, NOT A QUEUE. The second caller is told 409 and which run holds the
// workspace. A queued run would start minutes later against a tree the first
// turn has since rewritten, for a prompt written before it was.
//
// The shape is an earlier generation lock's: `SET key value PX ttl NX` to
// take it, a compare-and-expire on a timer to keep it, a compare-and-delete to
// give it back so an expired lease is never deleted by its stale holder, and an
// AbortSignal that fires when ownership is lost.

import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';

/**
 * How long a lease outlives its last renewal.
 *
 * This is crash recovery, not a turn duration limit: a live turn renews. It is
 * what a user waits after an API process dies holding their workspace, so it is
 * short — that lock's six hours suits a wizard nobody is typing into, not an
 * editor. 90 s is three renewals, so one slow Redis round-trip or a GC pause
 * does not cost a healthy turn its lease.
 */
export const WORKSPACE_TURN_LEASE_TTL_MS = 90_000;

export const TURN_IN_PROGRESS_CODE = 'turn_in_progress';

export interface TurnLeaseHolder {
  runId: string;
  threadId: string;
}

export interface WorkspaceTurnLease {
  /** Aborts when another holder is found on the key. Never on a Redis error. */
  signal: AbortSignal;
  /** Compare-and-delete. Never throws, and safe to call more than once. */
  release: () => Promise<void>;
}

export type TurnLeaseResult =
  | { acquired: true; lease: WorkspaceTurnLease }
  /** `holder` is null only when the key vanished between the refusal and the read. */
  | { acquired: false; holder: TurnLeaseHolder | null };

interface LeaseLog {
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export function workspaceTurnLeaseKey(workspaceId: string): string {
  return `workspace:${workspaceId}:turn`;
}

// Renew when ours. When the key is GONE — Redis was unreachable for longer than
// the TTL, or was restarted — take it back rather than abort: nobody else holds
// the workspace, and killing a turn the user is paying for because of a blip
// they cannot see protects nothing. Only a DIFFERENT holder is a lost lease.
const RENEW_LUA =
  "local v = redis.call('get', KEYS[1]) " +
  "if v == ARGV[1] then redis.call('pexpire', KEYS[1], ARGV[2]) return 1 end " +
  "if not v then redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 1 end " +
  'return 0';

const RELEASE_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function parseHolder(value: string | null): TurnLeaseHolder | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as Partial<TurnLeaseHolder>;
    return typeof v.runId === 'string' && typeof v.threadId === 'string'
      ? { runId: v.runId, threadId: v.threadId }
      : null;
  } catch {
    return null;
  }
}

/**
 * Who holds the workspace's turn slot right now, or null.
 *
 * A run's ROW closes before its post-turn phase; the lease is what says the
 * phase is still going. Null on a Redis error: every caller treats "unknown"
 * as "nobody", and the claim itself is what fails closed.
 */
export async function readWorkspaceTurnHolder(
  redis: Pick<Redis, 'get'>,
  workspaceId: string,
): Promise<TurnLeaseHolder | null> {
  return parseHolder(await redis.get(workspaceTurnLeaseKey(workspaceId)).catch(() => null));
}

/**
 * Take the workspace's turn slot for `runId`, or say who has it.
 *
 * Throws only when Redis itself fails on the claim. That is fail-CLOSED on
 * purpose: the turn's stream is written to the same Redis, so a turn started
 * without it would have no stream either.
 */
export async function acquireWorkspaceTurnLease(
  redis: Pick<Redis, 'set' | 'get' | 'eval'>,
  args: { workspaceId: string; runId: string; threadId: string },
  log?: LeaseLog,
  ttlMs: number = WORKSPACE_TURN_LEASE_TTL_MS,
): Promise<TurnLeaseResult> {
  const key = workspaceTurnLeaseKey(args.workspaceId);
  // The holder's identity IS the value, so a refused caller learns the run id
  // from the same read that refused it; the token makes the value unguessable
  // and unique per claim, which is what the compare in both scripts relies on.
  const value = JSON.stringify({
    runId: args.runId,
    threadId: args.threadId,
    token: randomBytes(16).toString('hex'),
  });
  if ((await redis.set(key, value, 'PX', ttlMs, 'NX')) !== 'OK') {
    return { acquired: false, holder: parseHolder(await redis.get(key).catch(() => null)) };
  }

  let released = false;
  let renewing = false;
  const controller = new AbortController();
  const timer = setInterval(
    () => {
      if (released || renewing) return;
      renewing = true;
      void redis
        .eval(RENEW_LUA, 1, key, value, ttlMs)
        .then((renewed) => {
          if (Number(renewed) === 1 || released) return;
          clearInterval(timer);
          log?.error({ ...args }, 'workspace_turn_lease_lost');
          controller.abort();
        })
        .catch((err: unknown) => {
          // Not ownership lost: the key is still ours until its TTL says
          // otherwise, and the next tick tries again.
          log?.warn({ err, ...args }, 'workspace_turn_lease_renew_failed');
        })
        .finally(() => {
          renewing = false;
        });
    },
    Math.max(1, Math.floor(ttlMs / 3)),
  );
  // A lease must never be what keeps a draining process alive.
  timer.unref();

  return {
    acquired: true,
    lease: {
      signal: controller.signal,
      release: async (): Promise<void> => {
        if (released) return;
        released = true;
        clearInterval(timer);
        // A Redis blip on release must not fail a turn that has finished; the
        // TTL frees the key regardless. `try`, not `.catch`: a client that
        // throws synchronously must not escape either.
        try {
          await redis.eval(RELEASE_LUA, 1, key, value);
        } catch (err) {
          log?.warn({ err, ...args }, 'workspace_turn_lease_release_failed');
        }
      },
    },
  };
}
