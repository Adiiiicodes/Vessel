// The audit turn must CONTINUE the build's opencode session (warm cache, no
// @explore re-discovery) — and must still fall back to a cold session when the
// build already filled the context window. These are the wiring guards for the
// seam between the two turns: runOneEngineAstra has to (a) forward a
// resumeSessionId to the Controller, and (b) report back the session id plus how
// full that session was, or the caller has nothing to gate on.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SandboxPipelineService } from './pipeline.service.js';
import { AUDIT_SESSION_REUSE_MAX_TOKENS, auditResumeSessionId } from './audit-session.js';

const { runAstraSpy } = vi.hoisted(() => ({ runAstraSpy: vi.fn() }));

vi.mock('../controller/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../controller/index.js')>()),
  runAstraOverHttp: runAstraSpy,
}));

const ASTRA = {
  maxSpendUsd: 0.75,
  noProgressMs: 180_000,
  maxWallclockMs: 1_800_000,
  motionNoProgressMs: 420_000,
  motionMaxWallclockMs: 2_700_000,
  toolExecutionMs: 900_000,
};

/** Same lightweight isolation motion-watchdog.test.ts uses. */
function makeService(): SandboxPipelineService {
  const svc = Object.create(SandboxPipelineService.prototype) as SandboxPipelineService;
  Object.assign(svc, {
    config: { astra: ASTRA },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  return svc;
}

interface LedgerCall {
  callIndex: number;
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
}

/** One step-finish ledger entry, shaped like the Controller returns it. */
function call(input: number, read = 0, write = 0): LedgerCall {
  return { callIndex: 0, tokens: { input, output: 10, reasoning: 0, cache: { read, write } } };
}

/** The subset of the driven AstraRunSpec these tests assert on. */
interface DrivenSpec {
  resumeSessionId?: string | undefined;
}

function drivenSpec(): DrivenSpec {
  const calls = runAstraSpy.mock.calls as unknown as DrivenSpec[][];
  return calls.at(-1)![0]!;
}

function drive(over: Record<string, unknown> = {}): ReturnType<SandboxPipelineService['runOneEngineAstra']> {
  return makeService().runOneEngineAstra({
    bridgeIp: '10.0.0.5',
    port: 8000,
    containerId: 'c1',
    engine: 'anton',
    platform: 'web',
    projectId: 'p1',
    generationId: 'g1',
    userId: 'u1',
    prompt: 'audit every interactive element',
    outputDir: '/app',
    ...over,
  });
}

beforeEach(() => {
  runAstraSpy.mockReset();
  runAstraSpy.mockResolvedValue({
    outcome: 'completed',
    // The driver always sets this; a double that omits it is not a run result.
    permissionDenials: [],
    cancelled: false,
    connectFailed: false,
    timedOut: false,
    sessionId: 'ses_build',
    calls: [call(2_000, 38_000)],
  });
});

describe('runOneEngineAstra session seam', () => {
  it('forwards resumeSessionId to the Controller so the audit continues the build session', async () => {
    await drive({ resumeSessionId: 'ses_build' });
    expect(drivenSpec().resumeSessionId).toBe('ses_build');
  });

  it('drives a FRESH session when no resumeSessionId is given (build + refine unchanged)', async () => {
    await drive();
    expect(drivenSpec().resumeSessionId).toBeUndefined();
  });

  it('reports the session id and end-of-turn context size back to the caller', async () => {
    const res = await drive();
    expect(res.sessionId).toBe('ses_build');
    // input + cache.read of the LAST metered step.
    expect(res.contextTokens).toBe(40_000);
  });

  it('reports contextTokens 0 when nothing was metered, which forces a fresh audit session', async () => {
    runAstraSpy.mockResolvedValue({
      outcome: 'completed',
      // The driver always sets this; a double that omits it is not a run result.
      permissionDenials: [],
      cancelled: false,
      connectFailed: false,
      timedOut: false,
      sessionId: 'ses_build',
      calls: [],
    });
    const res = await drive();
    expect(res.contextTokens).toBe(0);
    expect(auditResumeSessionId(res)).toBeUndefined();
  });

  it('end-to-end gate: a small build reuses, a context-saturated build does not', async () => {
    const small = await drive();
    expect(auditResumeSessionId(small)).toBe('ses_build');

    runAstraSpy.mockResolvedValue({
      outcome: 'completed',
      // The driver always sets this; a double that omits it is not a run result.
      permissionDenials: [],
      cancelled: false,
      connectFailed: false,
      timedOut: false,
      sessionId: 'ses_build',
      calls: [call(AUDIT_SESSION_REUSE_MAX_TOKENS + 1)],
    });
    const saturated = await drive();
    expect(auditResumeSessionId(saturated)).toBeUndefined();
  });

  it('a connect failure yields no session to reuse (mobile/dual sibling unaffected)', async () => {
    const res = await drive({ bridgeIp: null });
    expect(res.sessionId).toBeNull();
    expect(auditResumeSessionId(res)).toBeUndefined();
  });
});
