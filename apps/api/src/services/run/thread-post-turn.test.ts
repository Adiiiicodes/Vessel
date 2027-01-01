// The post-turn phase of a thread turn — preview ladder, checks, the durable
// close before them, abandoned work and the repair turn — against the same
// scripted agent as `thread-turn.test.ts` (fixtures: `thread-turn.fixtures.ts`).

import { describe, it, expect, vi } from 'vitest';
import { runThreadTurn } from './thread-turn.js';
import { THREAD_POST_TURN_MAX_FINDINGS, THREAD_POST_TURN_REPAIR } from './thread-policy.js';
import type { AstraRunResult, AstraRunSpec } from '../controller/types.js';
import { emptyVerification } from '../controller/verification.js';
import {
  BROKEN_PAGE,
  driven,
  fakeAgent,
  HAPPY_TURN,
  harness,
  IDLE,
  postTurnOf,
  postTurnPort,
  scriptedDrive,
} from './thread-turn.fixtures.js';

// ── AFTER A TURN THAT CHANGED FILES ─────────────────────────────────────────

describe('after a turn that changed files', () => {
  it('captures the pages first, then checks the preview and the app, and reports both on the run', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    const { port, calls } = postTurnPort({
      repair: false,
      capturePages: async () => {
        // Before the agent is driven: a baseline read after it wrote is not one.
        expect(h.drivenSpecs).toHaveLength(0);
        calls.push('capturePages');
        return ['app/page.tsx'];
      },
      runChecks: async (spec) => {
        calls.push('runChecks');
        expect(spec.pagesBefore).toEqual(['app/page.tsx']);
        return { ran: ['page-sweep'], findings: [BROKEN_PAGE], skipped: [] };
      },
    });
    h.deps.postTurn = port;

    const out = await runThreadTurn(h.deps, h.input);

    expect(calls).toEqual(['capturePages', 'ensurePreview', 'runChecks']);
    // FINDINGS ARE REPORTED: the turn did what it was asked, and stays a success.
    expect(out.status).toBe('succeeded');
    expect(h.finished[0]).toMatchObject({ status: 'succeeded' });
    expect(postTurnOf(h)).toMatchObject({
      preview: { ok: true, rungReached: 0, reason: null },
      checks: { ran: ['page-sweep'], findingsTotal: 1, findings: [{ route: '/pricing', severity: 'error' }] },
      timedOut: false,
    });
    // On the stream as an existing `status` frame, before the terminal.
    const names = h.frames.map((f) => f.event);
    const told = h.frames.findIndex(
      (f) => f.event === 'status' && String(f.data['text']).includes('1 problem found'),
    );
    expect(told).toBeGreaterThan(-1);
    expect(told).toBeLessThan(names.indexOf('run_complete'));
    expect(names).not.toContain('run_error');
    // Repair switched off for this turn: the findings are only reported.
    expect(h.drivenSpecs).toHaveLength(1);
  });

  it('is skipped — baseline included — for a chat turn, even one whose stream shows a write', async () => {
    const h = harness(fakeAgent(HAPPY_TURN), { intent: 'chat' });
    const { port, calls } = postTurnPort();
    h.deps.postTurn = port;
    const out = await runThreadTurn(h.deps, h.input);
    expect(out.status).toBe('succeeded');
    expect(calls).toEqual([]);
    expect(postTurnOf(h)).toBeUndefined();
  });

  it('is skipped for a build turn that wrote nothing', async () => {
    const h = harness(fakeAgent(() => undefined));
    const { port, calls } = postTurnPort();
    h.deps.postTurn = port;
    h.deps.drive = (async (spec: AstraRunSpec) => {
      h.drivenSpecs.push(spec as unknown as Record<string, unknown>);
      return driven();
    }) as never;
    await runThreadTurn(h.deps, h.input);
    expect(calls).toEqual(['capturePages']);
  });

  it('is skipped for a cancelled turn', async () => {
    const h = harness(
      fakeAgent(async (emit) => {
        HAPPY_TURN((ev) => {
          if (ev !== IDLE) emit(ev);
        });
        await new Promise((r) => setTimeout(r, 5_000));
      }),
    );
    const { port, calls } = postTurnPort();
    h.deps.postTurn = port;
    const turn = runThreadTurn(h.deps, h.input);
    await new Promise((r) => setTimeout(r, 150));
    h.controllers[0]?.abort();
    expect((await turn).status).toBe('cancelled');
    expect(calls).toEqual(['capturePages']);
  });

  it('is skipped for a failed turn', async () => {
    const h = harness(fakeAgent(() => undefined));
    const { port, calls } = postTurnPort();
    h.deps.postTurn = port;
    h.deps.drive = scriptedDrive(h, driven({ outcome: 'failed', sawTerminal: false }));
    expect((await runThreadTurn(h.deps, h.input)).status).toBe('failed');
    expect(calls).toEqual(['capturePages']);
  });

  it('a throwing ladder or check does not fail the run, and does not cost the other its verdict', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    const { port, calls } = postTurnPort({
      capturePages: async () => {
        throw new Error('exec failed');
      },
      ensurePreview: async () => {
        throw new Error('docker went away');
      },
    });
    h.deps.postTurn = port;
    const out = await runThreadTurn(h.deps, h.input);
    expect(out.status).toBe('succeeded');
    expect(calls).toEqual(['runChecks']);
    expect(postTurnOf(h)).toMatchObject({ preview: null, checks: { ran: ['page-sweep'] } });

    const h2 = harness(fakeAgent(HAPPY_TURN));
    h2.deps.postTurn = postTurnPort({
      runChecks: async () => {
        throw new Error('boom');
      },
    }).port;
    expect((await runThreadTurn(h2.deps, h2.input)).status).toBe('succeeded');
    expect(postTurnOf(h2)).toMatchObject({ preview: { ok: true }, checks: null });
    expect(h2.frames[h2.frames.length - 1]?.event).toBe('done');
  });

  it('gives up at its budget and closes the run as the success it was', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    let stopped = false;
    h.deps.postTurn = postTurnPort({
      budgetMs: 40,
      // An exec with no timeout, in a container that stopped answering.
      ensurePreview: ({ signal }) =>
        new Promise(() => {
          signal.addEventListener('abort', () => {
            stopped = true;
          });
        }),
    }).port;
    const out = await runThreadTurn(h.deps, h.input);
    expect(out.status).toBe('succeeded');
    expect(postTurnOf(h)).toMatchObject({ preview: null, checks: null, timedOut: true });
    // The abandoned work was told to stop.
    expect(stopped).toBe(true);
  });

  it('losing the workspace DURING the checks stops them, and does not un-succeed the turn', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    const lost = new AbortController();
    h.input.lease = { signal: lost.signal, release: async () => {} };
    h.deps.postTurn = postTurnPort({
      ensurePreview: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('stopped')));
          lost.abort();
        }),
    }).port;
    const out = await runThreadTurn(h.deps, h.input);
    // The agent's turn had already completed: `interrupted` would be a lie.
    expect(out.status).toBe('succeeded');
    expect(h.frames.map((f) => f.event)).toContain('run_complete');
    expect(postTurnOf(h)).toMatchObject({ preview: null, checks: null, timedOut: false });
  });

  it('caps the findings it stores, errors first', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    const many = Array.from({ length: THREAD_POST_TURN_MAX_FINDINGS + 5 }, (_, i) => ({
      ...BROKEN_PAGE,
      severity: 'advisory' as const,
      route: `/p${i}`,
    }));
    h.deps.postTurn = postTurnPort({
      runChecks: async () => ({ ran: ['page-sweep'], findings: [...many, BROKEN_PAGE], skipped: [] }),
    }).port;
    await runThreadTurn(h.deps, h.input);
    const checks = postTurnOf(h)?.checks;
    expect(checks?.findings).toHaveLength(THREAD_POST_TURN_MAX_FINDINGS);
    expect(checks?.findingsTotal).toBe(THREAD_POST_TURN_MAX_FINDINGS + 6);
    expect(checks?.findings[0]).toMatchObject({ severity: 'error', route: '/pricing' });
  });

  it('records the agent s own build gate, and a gate that ran counts as a change', async () => {
    const gate = emptyVerification();
    gate.verify = { ...gate.verify, runs: 2, failed: 2, giveUps: 1, failedChecks: ['typecheck'] };
    // No file frame on the stream (a bash-only change), and no port at all.
    const h = harness(fakeAgent(() => undefined));
    h.deps.drive = (async () => driven({ verification: gate })) as never;
    await runThreadTurn(h.deps, h.input);
    expect(postTurnOf(h)).toMatchObject({
      verification: { verify: { giveUps: 1, failedChecks: ['typecheck'] } },
      preview: null,
      checks: null,
    });

    const h2 = harness(fakeAgent(() => undefined));
    const { port, calls } = postTurnPort();
    h2.deps.postTurn = port;
    h2.deps.drive = (async () => driven({ verification: gate })) as never;
    await runThreadTurn(h2.deps, h2.input);
    expect(calls).toEqual(['capturePages', 'ensurePreview', 'runChecks']);
    expect(postTurnOf(h2)?.verification).toMatchObject({ verify: { giveUps: 1 } });
  });
});

describe('the turn is durable BEFORE its post-turn phase', () => {
  const call = (costUsd: number): AstraRunResult['calls'][number] =>
    ({
      callIndex: 0,
      provider: 'p',
      model: 'm',
      tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      costUsd,
      finishReason: 'stop',
      callTs: new Date(0).toISOString(),
    }) as never;

  it('has closed the run, written the answer, the ledger and the session size, and charged, when the phase starts', async () => {
    const h = harness(fakeAgent(() => undefined));
    const messages: string[] = [];
    const metas: number[] = [];
    h.deps.threads.insertMessage = (async (m: { content: string }) => {
      messages.push(m.content);
      return {};
    }) as never;
    h.deps.threads.setAgentSessionMeta = (async (_t: string, _p: string, meta: { contextTokens: number }) => {
      metas.push(meta.contextTokens);
    }) as never;
    h.deps.drive = scriptedDrive(
      h,
      driven({ spentUsd: 1.2, calls: [call(1.2)], contextTokens: 900, promptMessageId: 'msg_1' }),
    );
    let charged = 0;
    h.input.onRunClosed = async () => {
      charged += 1;
    };
    // What an API restart 60 s into the preview ladder would leave behind. (With
    // the repair pass on, the charge waits for the repair, so this is the
    // report-only path.)
    let atPhaseStart: Record<string, unknown> | undefined;
    h.deps.postTurn = postTurnPort({
      repair: false,
      ensurePreview: async () => {
        atPhaseStart = {
          finished: [...h.finished],
          messages: [...messages],
          ledger: h.ledger.length,
          metas: [...metas],
          charged,
        };
        return { ok: true, lane: 'web', rungReached: 0, reason: null, notBootable: false };
      },
    }).port;

    await runThreadTurn(h.deps, h.input);

    expect(atPhaseStart).toMatchObject({
      finished: [
        {
          status: 'succeeded',
          terminationReason: 'completed',
          costUsd: '1.200000',
          summary: { agentSessionId: 'ses_new', agentMessageId: 'msg_1' },
        },
      ],
      messages: ['Added the footer.'],
      ledger: 1,
      metas: [900],
      charged: 1,
    });
    // The phase only ADDS its report: nothing is written twice.
    expect(h.finished).toHaveLength(2);
    expect(h.finished[1]).toMatchObject({ status: 'succeeded', summary: { postTurn: { preview: { ok: true } } } });
    expect(messages).toEqual(['Added the footer.']);
    expect(h.ledger).toHaveLength(1);
    expect(metas).toEqual([900]);
    expect(charged).toBe(1);
  });

  it('a charge that throws does not cost the turn its phase or its ending', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    const { port, calls } = postTurnPort();
    h.deps.postTurn = port;
    h.input.onRunClosed = () => {
      throw new Error('billing down');
    };
    const out = await runThreadTurn(h.deps, h.input);
    expect(out.status).toBe('succeeded');
    expect(calls).toContain('runChecks');
    expect(h.frames[h.frames.length - 1]?.event).toBe('done');
  });
});

describe('post-turn work that outlives its budget', () => {
  it('keeps the workspace until it has actually stopped, and closes the run without waiting for it', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    let released = 0;
    h.input.lease = {
      signal: new AbortController().signal,
      release: async () => {
        released += 1;
      },
    };
    // A clean dev-server boot: told to stop at the deadline, still running.
    let bootReturns!: () => void;
    h.deps.postTurn = postTurnPort({
      budgetMs: 40,
      ensurePreview: () =>
        new Promise((resolve) => {
          bootReturns = () => resolve({ ok: true, lane: 'web', rungReached: 3, reason: null, notBootable: false });
        }),
    }).port;

    const out = await runThreadTurn(h.deps, h.input);

    expect(out.status).toBe('succeeded');
    expect(h.frames[h.frames.length - 1]?.event).toBe('done');
    // The next turn would start under the boot that is still restarting the server.
    expect(released).toBe(0);
    bootReturns();
    await vi.waitFor(() => expect(released).toBe(1));
  });

  it('gives the workspace back before the terminal frames when the phase finished in time', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    const releasedAt: number[] = [];
    h.input.lease = {
      signal: new AbortController().signal,
      release: async () => {
        releasedAt.push(h.frames.length);
      },
    };
    h.deps.postTurn = postTurnPort().port;
    await runThreadTurn(h.deps, h.input);
    expect(releasedAt).toEqual([h.frames.findIndex((f) => f.event === 'run_complete')]);
  });

  it('drives no repair under it, even with repair on', async () => {
    const h = harness(fakeAgent(() => undefined));
    h.deps.postTurn = postTurnPort({
      repair: true,
      budgetMs: 40,
      // A preview the ladder could not bring back is otherwise repaired.
      ensurePreview: async () => ({ ok: false, lane: 'web', rungReached: 3, reason: 'build error', notBootable: false }),
      runChecks: () => new Promise(() => {}),
    }).port;
    h.deps.drive = scriptedDrive(h, driven());
    await runThreadTurn(h.deps, h.input);
    expect(postTurnOf(h)).toMatchObject({ preview: { ok: false }, timedOut: true });
    expect(h.drivenSpecs).toHaveLength(1);
  });
});

describe('the post-turn repair turn', () => {
  const call = (costUsd: number, callIndex = 0): AstraRunResult['calls'][number] =>
    ({
      callIndex,
      provider: 'p',
      model: 'm',
      tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      costUsd,
      finishReason: 'stop',
      callTs: new Date(0).toISOString(),
    }) as never;

  it('is ON by default', () => {
    expect(THREAD_POST_TURN_REPAIR).toBe(true);
  });

  it('OFF (opted out): error findings are reported and nothing more is driven', async () => {
    const h = harness(fakeAgent(() => undefined));
    h.deps.postTurn = postTurnPort({
      repair: false,
      runChecks: async () => ({ ran: ['page-sweep'], findings: [BROKEN_PAGE], skipped: [] }),
    }).port;
    h.deps.drive = scriptedDrive(h, driven());
    await runThreadTurn(h.deps, h.input);
    expect(h.drivenSpecs).toHaveLength(1);
    expect(postTurnOf(h)?.repair).toBeUndefined();
  });

  it('ON: drives ONE follow-up in the same session with the findings, then only reports', async () => {
    const h = harness(fakeAgent(() => undefined));
    const { port, calls } = postTurnPort({
      repair: true,
      // Still broken after the repair: a second repair would be the recursion.
      runChecks: async () => {
        calls.push('runChecks');
        return { ran: ['page-sweep'], findings: [BROKEN_PAGE], skipped: [] };
      },
    });
    h.deps.postTurn = port;
    h.deps.drive = scriptedDrive(
      h,
      driven({ spentUsd: 0.5, calls: [call(0.5)], contextTokens: 100 }),
      // The repair itself fails: it must not fail the turn it was repairing.
      driven({ outcome: 'failed', text: 'Guarded plans.', spentUsd: 0.25, calls: [call(0.25)], contextTokens: 180 }),
    );

    const out = await runThreadTurn(h.deps, h.input);

    expect(h.drivenSpecs).toHaveLength(2);
    const repair = h.drivenSpecs[1]!;
    expect(repair['resumeSessionId']).toBe('ses_new');
    expect(repair['requireResume']).toBe(true);
    expect(repair['prompt']).toContain('> /pricing answered 500');
    // What is left of the turn's cap, not a fresh one.
    expect(repair['maxSpendUsd']).toBeCloseTo(4.5);
    expect(calls).toEqual(['capturePages', 'ensurePreview', 'runChecks', 'ensurePreview', 'runChecks']);

    expect(out.status).toBe('succeeded');
    expect(postTurnOf(h)).toMatchObject({ repair: { outcome: 'failed' }, checks: { findingsTotal: 1 } });
    // Its cost is the run's cost, and its calls are in the ledger under distinct indexes.
    expect(out.costUsd).toBeCloseTo(0.75);
    expect(h.ledger.map((r) => r['call_index'])).toEqual([0, 1]);
  });

  it('ON: drives nothing when the findings are only advisory, or the turn is winding down', async () => {
    const advisory = { ...BROKEN_PAGE, severity: 'advisory' as const };
    const h = harness(fakeAgent(() => undefined));
    h.deps.postTurn = postTurnPort({
      repair: true,
      runChecks: async () => ({ ran: ['page-sweep'], findings: [advisory], skipped: [] }),
    }).port;
    h.deps.drive = scriptedDrive(h, driven());
    await runThreadTurn(h.deps, h.input);
    expect(h.drivenSpecs).toHaveLength(1);

    const h2 = harness(fakeAgent(() => undefined));
    h2.deps.postTurn = postTurnPort({
      repair: true,
      runChecks: async () => ({ ran: ['page-sweep'], findings: [BROKEN_PAGE], skipped: [] }),
    }).port;
    h2.deps.drive = scriptedDrive(h2, driven({ spendWinddown: true }));
    await runThreadTurn(h2.deps, h2.input);
    expect(h2.drivenSpecs).toHaveLength(1);
  });

  it('ON: a preview the ladder could not bring back is repaired; a workspace with no dev server is not', async () => {
    const down = { ok: false, lane: 'web' as const, rungReached: 3 as const, reason: 'GET / answered 500', notBootable: false };
    const h = harness(fakeAgent(() => undefined));
    h.deps.postTurn = postTurnPort({ repair: true, ensurePreview: async () => down }).port;
    h.deps.drive = scriptedDrive(h, driven(), driven());
    await runThreadTurn(h.deps, h.input);
    expect(h.drivenSpecs).toHaveLength(2);
    expect(h.drivenSpecs[1]!['prompt']).toContain('GET / answered 500');

    const h2 = harness(fakeAgent(() => undefined));
    h2.deps.postTurn = postTurnPort({
      repair: true,
      ensurePreview: async () => ({ ...down, notBootable: true }),
    }).port;
    h2.deps.drive = scriptedDrive(h2, driven());
    await runThreadTurn(h2.deps, h2.input);
    expect(h2.drivenSpecs).toHaveLength(1);
  });
});
