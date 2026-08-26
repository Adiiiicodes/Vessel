import { describe, it, expect } from 'vitest';
import {
  AUDIT_SESSION_REUSE_MAX_TOKENS,
  AUDIT_SESSION_REUSE_CONTEXT_RATIO,
  auditResumeSessionId,
  contextTokensFromCalls,
} from './audit-session.js';
import { MODEL_CONTEXT_TOKENS } from '../controller/opencode-config.js';

describe('audit session reuse gate', () => {
  it('derives the ceiling from the CONFIGURED model context window', () => {
    // One source of truth: the same 131k the container's opencode config pins.
    expect(AUDIT_SESSION_REUSE_MAX_TOKENS).toBe(
      Math.floor(MODEL_CONTEXT_TOKENS * AUDIT_SESSION_REUSE_CONTEXT_RATIO),
    );
    expect(AUDIT_SESSION_REUSE_MAX_TOKENS).toBeLessThan(MODEL_CONTEXT_TOKENS);
  });

  it('reuses the build session when it is under the headroom threshold', () => {
    expect(auditResumeSessionId({ sessionId: 'ses_build', contextTokens: 40_000 })).toBe('ses_build');
  });

  it('falls back to a fresh session when the build session is near the window', () => {
    expect(
      auditResumeSessionId({ sessionId: 'ses_build', contextTokens: AUDIT_SESSION_REUSE_MAX_TOKENS }),
    ).toBeUndefined();
    expect(auditResumeSessionId({ sessionId: 'ses_build', contextTokens: MODEL_CONTEXT_TOKENS })).toBeUndefined();
  });

  it('falls back when the context size is unknown or there is no session', () => {
    // 0 metered steps ⇒ we cannot prove headroom ⇒ today's fresh-session behaviour.
    expect(auditResumeSessionId({ sessionId: 'ses_build', contextTokens: 0 })).toBeUndefined();
    expect(auditResumeSessionId({ sessionId: null, contextTokens: 10_000 })).toBeUndefined();
    expect(auditResumeSessionId(undefined)).toBeUndefined();
  });
});

describe('contextTokensFromCalls', () => {
  const call = (
    input: number,
    read = 0,
    write = 0,
  ): { tokens: { input: number; cache: { read: number; write: number } } } => ({
    tokens: { input, cache: { read, write } },
  });

  it('uses the LAST call prompt size, not the sum across the turn', () => {
    // Every step re-sends the conversation, so summing would over-count ~10x.
    expect(contextTokensFromCalls([call(1_000), call(5_000), call(9_000)])).toBe(9_000);
  });

  it('counts cached prompt tokens as context occupancy', () => {
    // A cache READ still occupies the window — it is the same prompt, billed cheaper.
    expect(contextTokensFromCalls([call(2_000, 30_000, 1_000)])).toBe(33_000);
  });

  it('returns 0 when no step was metered', () => {
    expect(contextTokensFromCalls([])).toBe(0);
  });
});
