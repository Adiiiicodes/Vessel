// The refinement warm-start gate. Every assertion here is about one thing:
// reuse must be EARNED. A cold start is always correct-but-expensive, so any
// input we cannot verify has to land there rather than on a resume that either
// 404s or lands mid-compaction.

import { describe, it, expect, vi } from 'vitest';
import {
  decideRefineSessionReuse,
  sameInvocationResumeSessionId,
  contextTokensFromCalls,
  SESSION_REUSE_MAX_TOKENS,
} from './session-reuse.js';

const CONTAINER = 'container-a';

function call(input: number, read = 0, write = 0): { tokens: { input: number; cache: { read: number; write: number } } } {
  return { tokens: { input, cache: { read, write } } };
}

describe('decideRefineSessionReuse', () => {
  it('reuses a live session that has headroom', async () => {
    const probeLive = vi.fn().mockResolvedValue(true);
    const d = await decideRefineSessionReuse({
      sessionId: 'ses_1',
      meta: { contextTokens: 10_000, containerId: CONTAINER },
      containerId: CONTAINER,
      probeLive,
    });
    expect(d).toEqual({ resumeSessionId: 'ses_1', reason: 'reuse' });
    expect(probeLive).toHaveBeenCalledWith('ses_1');
  });

  it('starts fresh when the project has no session yet', async () => {
    const probeLive = vi.fn();
    const d = await decideRefineSessionReuse({
      sessionId: null,
      meta: null,
      containerId: CONTAINER,
      probeLive,
    });
    expect(d.resumeSessionId).toBeNull();
    expect(d.reason).toBe('no_session');
    expect(probeLive).not.toHaveBeenCalled();
  });

  it('treats unknown context occupancy as no headroom, not as empty', async () => {
    // The dangerous reading is "no number means the session is fresh". Resuming
    // on that guess can land straight in a mid-turn compaction, which is worse
    // than the cold session it replaced.
    const probeLive = vi.fn();
    for (const meta of [null, {}, { contextTokens: 0 }, { containerId: CONTAINER }]) {
      const d = await decideRefineSessionReuse({
        sessionId: 'ses_1',
        meta,
        containerId: CONTAINER,
        probeLive,
      });
      expect(d.resumeSessionId).toBeNull();
      expect(d.reason).toBe('unknown_context');
    }
    expect(probeLive).not.toHaveBeenCalled();
  });

  it('refuses a session already at the context ceiling', async () => {
    const probeLive = vi.fn();
    const d = await decideRefineSessionReuse({
      sessionId: 'ses_1',
      meta: { contextTokens: SESSION_REUSE_MAX_TOKENS, containerId: CONTAINER },
      containerId: CONTAINER,
      probeLive,
    });
    expect(d.reason).toBe('context_full');
    // The ceiling is checked BEFORE the probe — a full session is refused for
    // free, without a network round-trip.
    expect(probeLive).not.toHaveBeenCalled();
  });

  it('STILL probes when the container changed — the session rides the volume', async () => {
    // This used to refuse for free on "a session cannot be live in a container
    // that did not create it". The premise is false: OPENCODE_DB lives at
    // /app/.opencode/opencode.db, inside the project volume, so the session is
    // dehydrated and hydrated with the project and travels across containers.
    //
    // And every resume claims a FRESH warm container, so this test was true on
    // essentially every refine that mattered — reuse was refused unconditionally
    // before the probe that would have said otherwise ever ran, costing a cold
    // session at ~3.8x the uncached input tokens on every single refinement.
    const probeLive = vi.fn().mockResolvedValue(true);
    const d = await decideRefineSessionReuse({
      sessionId: 'ses_1',
      meta: { contextTokens: 10_000, containerId: 'container-old' },
      containerId: CONTAINER,
      probeLive,
    });
    expect(probeLive).toHaveBeenCalledWith('ses_1');
    expect(d.reason).toBe('reuse');
    expect(d.resumeSessionId).toBe('ses_1');
  });

  it('still refuses a changed container when the session is genuinely gone', async () => {
    // Dropping the short-circuit must not make reuse optimistic: the probe is
    // now the only liveness test, so it has to be the one that decides.
    const probeLive = vi.fn().mockResolvedValue(false);
    const d = await decideRefineSessionReuse({
      sessionId: 'ses_1',
      meta: { contextTokens: 10_000, containerId: 'container-old' },
      containerId: CONTAINER,
      probeLive,
    });
    expect(d.reason).toBe('not_live');
    expect(d.resumeSessionId).toBeNull();
  });

  it('still probes when no container id was recorded', async () => {
    // Pre-056 rows have no containerId. That is not evidence of a match, so the
    // free negative cannot fire and the probe has to answer.
    const probeLive = vi.fn().mockResolvedValue(true);
    const d = await decideRefineSessionReuse({
      sessionId: 'ses_1',
      meta: { contextTokens: 10_000 },
      containerId: CONTAINER,
      probeLive,
    });
    expect(d.reason).toBe('reuse');
    expect(probeLive).toHaveBeenCalledOnce();
  });

  it('starts fresh when the session is gone from the running process', async () => {
    // The exact failure this gate exists for: the id persisted fine, but the
    // opencode process that owns it no longer has it open. Prompting it would
    // 404 and the turn would silently do nothing.
    const d = await decideRefineSessionReuse({
      sessionId: 'ses_1',
      meta: { contextTokens: 10_000, containerId: CONTAINER },
      containerId: CONTAINER,
      probeLive: vi.fn().mockResolvedValue(false),
    });
    expect(d.resumeSessionId).toBeNull();
    expect(d.reason).toBe('not_live');
  });

  it('starts fresh when the probe itself throws', async () => {
    const d = await decideRefineSessionReuse({
      sessionId: 'ses_1',
      meta: { contextTokens: 10_000, containerId: CONTAINER },
      containerId: CONTAINER,
      probeLive: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    });
    expect(d.reason).toBe('not_live');
  });
});

describe('sameInvocationResumeSessionId', () => {
  it('continues a session with headroom', () => {
    expect(sameInvocationResumeSessionId({ sessionId: 'ses_1', contextTokens: 1000 })).toBe('ses_1');
  });

  it('refuses on missing session, unmeasured context, or a full window', () => {
    expect(sameInvocationResumeSessionId(undefined)).toBeUndefined();
    expect(sameInvocationResumeSessionId({ sessionId: null, contextTokens: 10 })).toBeUndefined();
    expect(sameInvocationResumeSessionId({ sessionId: 'ses_1', contextTokens: 0 })).toBeUndefined();
    expect(
      sameInvocationResumeSessionId({ sessionId: 'ses_1', contextTokens: SESSION_REUSE_MAX_TOKENS }),
    ).toBeUndefined();
  });
});

describe('contextTokensFromCalls', () => {
  it('reads the LAST call, because that prompt is the whole conversation', () => {
    // Summing would over-count enormously: every step re-sends the history.
    expect(contextTokensFromCalls([call(100, 10, 5), call(900, 90, 10)])).toBe(1000);
  });

  it('is 0 when nothing was metered', () => {
    expect(contextTokensFromCalls([])).toBe(0);
  });
});
