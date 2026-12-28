// The three turn-safety mechanisms as a thread turn sees them: what a user is
// told when a turn fails (`turn-failure.ts`), how much a turn may spend
// (`turn-budget.ts`), and what happens to the workspace lease
// (`workspace-turn-lease.ts`) on every way out of `runThreadTurn`.
//
// The driver is SCRIPTED here (the `drive` seam). `thread-turn.test.ts` runs the
// real one for the guardrails; these are about what is done with its result.

import { describe, it, expect, vi, type Mock } from 'vitest';
import type { AstraRunResult, AstraRunSpec } from '../controller/types.js';
import { runThreadTurn, type ThreadTurnDeps, type ThreadTurnInput } from './thread-turn.js';
import { turnFailure, type TurnFailureCode } from './turn-failure.js';
import { providerFailure } from '../controller/provider-failure.js';
import { emptyVerification } from '../controller/verification.js';
import { boundTurnSpend, MIN_TURN_SPEND_USD, walletCeilingUsd } from './turn-budget.js';

/** A provider error as opencode reports it — a key, a URL, a model id. */
const RAW = 'AI_APICallError: 401 Unauthorized — key sk-or-v1-9f2c is invalid (https://openrouter.ai/api/v1)';

const result = (over: Record<string, unknown> = {}): AstraRunResult =>
  ({
    platform: 'web',
    outcome: 'completed',
    sessionId: 'ses_1',
    resumedSession: false,
    resumeUnavailable: false,
    cancelled: false,
    connectFailed: false,
    timedOut: false,
    spendCapped: false,
    spendWinddown: false,
    text: '',
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    spentUsd: 0,
    calls: [],
    sawTerminal: true,
    truncated: false,
    continuations: 0,
    permissionDenials: [],
    permissionUnanswered: false,
    promptMessageId: null,
    errorMessage: null,
    verification: emptyVerification(),
    contextTokens: 0,
    ...over,
  }) as never;

const failed = (over: Record<string, unknown> = {}): AstraRunResult =>
  result({ outcome: 'failed', sawTerminal: false, ...over });

describe('turnFailure — what a user is told', () => {
  const code = (res: AstraRunResult | null, reason: string, extra: object = {}): TurnFailureCode | undefined =>
    turnFailure({ result: res, terminationReason: reason as never, ...extra })?.code;

  it('says nothing about a turn that completed', () => {
    expect(turnFailure({ result: result(), terminationReason: 'completed' })).toBeNull();
  });

  it('names each ending the driver can report', () => {
    expect(code(result({ cancelled: true }), 'aborted_by_user')).toBe('cancelled');
    expect(code(failed({ spendCapped: true }), 'timed_out')).toBe('spend_cap');
    expect(code(failed({ timedOut: true, permissionUnanswered: true }), 'unanswered_permission')).toBe(
      'permission_unanswered',
    );
    expect(code(failed({ timedOut: true }), 'timed_out')).toBe('timed_out');
    expect(code(failed({ connectFailed: true }), 'failed_engine')).toBe('agent_unreachable');
    expect(code(failed(), 'failed_engine')).toBe('unknown');
    // The turn that threw before the driver returned has no result at all.
    expect(code(null, 'failed_pipeline')).toBe('unknown');
  });

  it('believes the driver s provider verdict, and it outranks the stall it arrives as', () => {
    expect(code(failed({ providerFailure: providerFailure('authentication') }), 'failed_engine')).toBe('provider_auth');
    expect(code(failed({ providerFailure: providerFailure('quota') }), 'failed_engine')).toBe('provider_quota');
    // Repeated provider failures reach the caller as a watchdog timeout.
    expect(code(failed({ providerFailure: providerFailure('unavailable'), timedOut: true }), 'timed_out')).toBe(
      'provider_unavailable',
    );
  });

  it('does not tell a user to retry through an outage only an operator can end', () => {
    // `quota` is HTTP 402: the platform's provider account is out of credit.
    const quota = providerFailure('quota');
    expect(quota.retryable).toBe(false);
    const told = turnFailure({ result: failed({ providerFailure: quota }), terminationReason: 'failed_engine' })!;
    expect(told.action).toBe('contact_support');
    expect(`${told.title} ${told.detail}`).not.toMatch(/rate.?limit|few minutes/i);
    // The action agrees with the driver's `retryable` for every kind.
    for (const kind of ['authentication', 'quota', 'unavailable'] as const) {
      const pf = providerFailure(kind);
      const f = turnFailure({ result: failed({ providerFailure: pf }), terminationReason: 'failed_engine' })!;
      expect(f.action === 'retry').toBe(pf.retryable);
    }
  });

  it('places a provider error by its text when the driver gave no verdict', () => {
    expect(code(failed({ errorMessage: RAW }), 'failed_engine')).toBe('provider_auth');
    // The DRIVER'S definitions: a rate limit is the provider being unavailable…
    expect(code(failed({ errorMessage: 'Rate limit exceeded: 429' }), 'failed_engine')).toBe('provider_unavailable');
    // …and `quota` is the platform's own account being out of money.
    expect(code(failed({ errorMessage: '402 Payment Required: insufficient credits' }), 'failed_engine')).toBe(
      'provider_quota',
    );
    expect(code(failed({ errorMessage: 'upstream 503 Service Unavailable' }), 'failed_engine')).toBe(
      'provider_unavailable',
    );
    expect(code(failed({ errorMessage: 'context length exceeded' }), 'failed_engine')).toBe('unknown');
  });

  it('a Stop outranks everything, as it does for the run row', () => {
    expect(code(failed({ cancelled: true, spendCapped: true, errorMessage: RAW }), 'aborted_by_user')).toBe(
      'cancelled',
    );
  });

  it('tells a wallet-capped turn to top up, and a platform-capped one to ask for less', () => {
    const capped = failed({ spendCapped: true });
    expect(turnFailure({ result: capped, terminationReason: 'timed_out', walletBound: true })).toMatchObject({
      code: 'credits_exhausted',
      action: 'topup',
    });
    expect(turnFailure({ result: capped, terminationReason: 'timed_out' })).toMatchObject({
      code: 'spend_cap',
      action: 'retry',
    });
  });

  it('does not call a lost lease a user cancel', () => {
    // The driver reports ANY abort as `cancelled`.
    expect(code(result({ cancelled: true }), 'failed_pipeline', { leaseLost: true })).toBe('interrupted');
  });

  it('never carries the engine s text, whatever it was', () => {
    for (const over of [{}, { timedOut: true }, { connectFailed: true }, { spendCapped: true }, { cancelled: true }]) {
      const f = turnFailure({ result: failed({ errorMessage: RAW, ...over }), terminationReason: 'failed_engine' })!;
      const shown = `${f.title} ${f.detail}`;
      expect(shown).not.toMatch(/sk-or|openrouter|401|AI_APICallError/);
      expect(['retry', 'topup', 'contact_support', 'none']).toContain(f.action);
      expect(f.incidentId).toMatch(/^[0-9a-f]{8}$/);
    }
  });

  it('keeps an incident id it was given, so the log line and the frame match', () => {
    expect(turnFailure({ result: null, terminationReason: 'failed_pipeline', incidentId: 'abc' })?.incidentId).toBe(
      'abc',
    );
  });
});

describe('the wallet-bounded spend cap', () => {
  const PRICING = { marginBps: 3000, costCentsPerCredit: 4 };

  it('prices a balance as the provider spend that would debit it', () => {
    // 10 credits = 40 cents charged = 40 / 1.3 cents of provider cost, less 5% headroom.
    expect(walletCeilingUsd(10, PRICING)).toBeCloseTo(0.2923, 4);
    expect(walletCeilingUsd(0, PRICING)).toBe(0);
    expect(walletCeilingUsd(Number.NaN, PRICING)).toBe(0);
  });

  it('takes the lower of the configured cap and the wallet', () => {
    expect(boundTurnSpend(2.5, 0.29)).toEqual({ maxSpendUsd: 0.29, walletBound: true });
    expect(boundTurnSpend(2.5, 40)).toEqual({ maxSpendUsd: 2.5, walletBound: false });
  });

  it('keeps the configured cap when the balance is not known', () => {
    expect(boundTurnSpend(2.5, undefined)).toEqual({ maxSpendUsd: 2.5, walletBound: false });
    expect(boundTurnSpend(2.5, null)).toEqual({ maxSpendUsd: 2.5, walletBound: false });
  });

  it('never hands the watchdog a zero cap, which would kill the turn on its first tick', () => {
    expect(boundTurnSpend(2.5, 0).maxSpendUsd).toBe(MIN_TURN_SPEND_USD);
  });
});

// ── runThreadTurn ───────────────────────────────────────────────────────────

interface Frame {
  event: string;
  data: Record<string, unknown>;
}

function harness(drive: (spec: AstraRunSpec) => Promise<AstraRunResult>): {
  deps: ThreadTurnDeps;
  input: ThreadTurnInput;
  frames: Frame[];
  finished: Array<Record<string, unknown>>;
  specs: AstraRunSpec[];
  info: Mock;
} {
  const frames: Frame[] = [];
  const finished: Array<Record<string, unknown>> = [];
  const specs: AstraRunSpec[] = [];
  const info = vi.fn();
  const deps: ThreadTurnDeps = {
    config: { agent: { maxSpendUsd: 2.5, spendWinddownRatio: 0.8 } } as never,
    log: { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    threads: {
      getAgentSessionFor: async () => null,
      getAgentSessionMeta: async () => null,
      setAgentSession: async () => {},
      setAgentSessionMeta: async () => {},
      insertMessage: async () => ({}) as never,
      listRecentMessages: async () => [],
    } as never,
    runs: {
      markRunning: async () => true,
      finish: async (args: Record<string, unknown>) => {
        finished.push(args);
        return true;
      },
    } as never,
    container: {
      getProjectContainerRow: async () => ({ container_id: 'ctr-1', status: 'running' }),
      getContainerEndpoints: async () => ({ host: '172.18.0.9', ports: { agent: 8000 } }),
    },
    resume: { resume: async () => ({}) },
    waitForEngineServices: async () => {},
    cancelRegistry: { register: () => {}, release: () => {} },
    probeSession: async () => false,
    drive: ((spec: AstraRunSpec) => {
      specs.push(spec);
      return drive(spec);
    }) as never,
  };
  return {
    deps,
    frames,
    finished,
    specs,
    info,
    input: {
      workspaceId: 'ws-1',
      threadId: 'th-1',
      runId: 'run-1',
      userId: 'user-1',
      prompt: 'add a footer',
      intent: 'build',
      platform: 'web',
      writer: { write: (event, data) => frames.push({ event, data: data as Record<string, unknown> }) },
    },
  };
}

/** A lease whose loss the test triggers, and whose release it can see. */
function fakeLease(): { lease: NonNullable<ThreadTurnInput['lease']>; lose: () => void; releases: () => number } {
  const controller = new AbortController();
  let releases = 0;
  return {
    lease: {
      signal: controller.signal,
      release: async () => {
        releases += 1;
      },
    },
    lose: () => controller.abort(),
    releases: () => releases,
  };
}

describe('a failed turn tells the user what happened, in the platform s words', () => {
  it('puts the taxonomy on the terminal frame and the run, and the engine s text on neither', async () => {
    const h = harness(async () => failed({ errorMessage: RAW }));
    await runThreadTurn(h.deps, h.input);

    const frame = h.frames.find((f) => f.event === 'run_error')!;
    expect(frame.data['code']).toBe('engine_failed');
    expect(frame.data['failure']).toMatchObject({ code: 'provider_auth', action: 'contact_support' });
    // The whole stream, not only the one frame.
    expect(JSON.stringify(h.frames)).not.toContain('sk-or-v1');
    expect(frame.data['message']).toBe((frame.data['failure'] as { title: string }).title);

    const summary = h.finished[0]!['summary'] as { failure: { incidentId: string } };
    expect(summary.failure).toEqual(frame.data['failure']);
    // The raw text is in the log, under the id the user was shown.
    const calls = h.info.mock.calls as Array<[Record<string, unknown>, string]>;
    const logged = calls.find((c) => c[1] === 'thread_turn_finished')![0];
    expect(logged).toMatchObject({ incidentId: summary.failure.incidentId, engineError: RAW });
  });

  it('does not send a thrown error s message down the stream either', async () => {
    const h = harness(async () => failed());
    h.deps.container.getContainerEndpoints = async () => {
      throw new Error('connect ECONNREFUSED 172.18.0.9:2375 (docker.sock)');
    };
    await runThreadTurn(h.deps, h.input);
    const frame = h.frames.find((f) => f.event === 'run_error')!;
    expect(frame.data).toMatchObject({ code: 'turn_failed', failure: { code: 'unknown' } });
    expect(JSON.stringify(h.frames)).not.toContain('docker.sock');
    expect(h.frames[h.frames.length - 1]?.event).toBe('done');
  });

  it('writes no failure for a turn that completed', async () => {
    const h = harness(async () => result({ text: 'done' }));
    await runThreadTurn(h.deps, h.input);
    expect(JSON.stringify(h.frames)).not.toContain('"failure"');
    expect((h.finished[0]!['summary'] as Record<string, unknown> | undefined)?.['failure']).toBeUndefined();
  });
});

describe('the turn s spend cap is bounded by the wallet', () => {
  it('drives with the wallet ceiling when it is the lower one, and records that it did', async () => {
    const h = harness(async () => failed({ spendCapped: true }));
    await runThreadTurn(h.deps, { ...h.input, walletCeilingUsd: 0.03 });
    expect(h.specs[0]?.maxSpendUsd).toBe(0.03);
    expect(h.finished[0]!['summary']).toMatchObject({
      walletBoundSpendUsd: 0.03,
      failure: { code: 'credits_exhausted', action: 'topup' },
    });
    const frame = h.frames.find((f) => f.event === 'run_cancelled')!;
    expect(frame.data).toMatchObject({ reason: 'spend_cap', failure: { code: 'credits_exhausted' } });
  });

  it('closes a turn the WALLET stopped as billable, so the cap drains the wallet it came from', async () => {
    // `failed` is never charged: three credits then bought a capped turn for ever.
    const h = harness(async () => failed({ spendCapped: true, spentUsd: 0.03 }));
    const out = await runThreadTurn(h.deps, { ...h.input, walletCeilingUsd: 0.03 });
    expect(out.status).toBe('succeeded_with_warnings');
    expect(h.finished[0]).toMatchObject({ status: 'succeeded_with_warnings', costUsd: '0.030000' });
    // What the user is told does not change: stopped, and why.
    expect(h.frames.find((f) => f.event === 'run_cancelled')?.data).toMatchObject({
      reason: 'spend_cap',
      failure: { code: 'credits_exhausted', action: 'topup' },
    });

    // The PLATFORM's cap is not the user's wallet, and stays unbilled.
    const platform = harness(async () => failed({ spendCapped: true }));
    await runThreadTurn(platform.deps, platform.input);
    expect(platform.finished[0]).toMatchObject({ status: 'failed' });

    // A Stop still outranks the cap, and a stopped run is not charged.
    const stopped = harness(async () => failed({ spendCapped: true, cancelled: true }));
    await runThreadTurn(stopped.deps, { ...stopped.input, walletCeilingUsd: 0.03 });
    expect(stopped.finished[0]).toMatchObject({ status: 'cancelled' });
  });

  it('keeps the configured cap for a wallet that can pay more, and when none was given', async () => {
    const rich = harness(async () => result());
    await runThreadTurn(rich.deps, { ...rich.input, walletCeilingUsd: 40 });
    expect(rich.specs[0]?.maxSpendUsd).toBe(2.5);

    const unknown = harness(async () => failed({ spendCapped: true }));
    await runThreadTurn(unknown.deps, unknown.input);
    expect(unknown.specs[0]?.maxSpendUsd).toBe(2.5);
    expect(unknown.finished[0]!['summary']).toMatchObject({ failure: { code: 'spend_cap' } });
  });
});

describe('the workspace lease across a turn', () => {
  it('is released before the terminal frames on a turn that finished', async () => {
    const l = fakeLease();
    const h = harness(async () => result({ text: 'ok' }));
    const releasedAt: number[] = [];
    const release = l.lease.release;
    l.lease.release = async () => {
      releasedAt.push(h.frames.length);
      await release();
    };
    await runThreadTurn(h.deps, { ...h.input, lease: l.lease });
    expect(l.releases()).toBe(1);
    // A client that answers `done` with its next turn must not be refused.
    // No terminal frame had been written yet when the lease went back.
    expect(releasedAt[0]).toBe(h.frames.findIndex((f) => f.event === 'run_complete'));
  });

  it('is released when the turn throws', async () => {
    const l = fakeLease();
    const h = harness(async () => {
      throw new Error('boom');
    });
    await runThreadTurn(h.deps, { ...h.input, lease: l.lease });
    expect(l.releases()).toBe(1);
  });

  it('is released when the run was already resolved before the turn started', async () => {
    const l = fakeLease();
    const h = harness(async () => result());
    h.deps.runs.markRunning = async () => false;
    await runThreadTurn(h.deps, { ...h.input, lease: l.lease });
    expect(l.releases()).toBe(1);
    expect(h.specs).toHaveLength(0);
  });

  it('stops the turn when the lease is lost, and does not call it a user cancel', async () => {
    const l = fakeLease();
    const h = harness(
      (spec) =>
        new Promise((resolve) => {
          // What the real driver does with an aborted signal.
          spec.abortSignal?.addEventListener('abort', () => resolve(result({ outcome: 'failed', cancelled: true })));
        }),
    );
    const turn = runThreadTurn(h.deps, { ...h.input, lease: l.lease });
    await vi.waitFor(() => expect(h.specs).toHaveLength(1));
    l.lose();
    const out = await turn;

    expect(out).toMatchObject({ status: 'failed', terminationReason: 'failed_pipeline' });
    const names = h.frames.map((f) => f.event);
    expect(names).not.toContain('run_cancelled');
    expect(h.frames.find((f) => f.event === 'run_error')?.data).toMatchObject({
      code: 'interrupted',
      failure: { code: 'interrupted', action: 'retry' },
    });
    expect(h.finished[0]).toMatchObject({ status: 'failed' });
    expect(l.releases()).toBe(1);
  });
});
