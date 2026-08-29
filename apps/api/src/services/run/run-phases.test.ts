// The phases, tested one at a time against a fake RunContext, plus the property
// that only the sequencer has: WHAT ORDER THEY RAN IN, and where a failure goes.
//
// Every phase in here used to be a method on a 15,000-line class whose only
// entry point took a 169-field spec, opened a Docker container and drove an LLM.
// That is why none of them had a focused test: reaching `stageStarterTemplate`
// meant standing up the whole run. They take an explicit input and a declared
// dependency surface now, so a fake is a plain object.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

import {
  RUN_PHASES,
  createRunContext,
  terminationReasonForPhaseFailure,
  type RunContext,
  type RunFailure,
  type RunPhaseName,
} from './run-context.js';
import { phasesRun, routePhaseFailureToFinalize, runPhase, terminationReasonFor } from './pipeline.js';
import { runPreparePhase, type PrepareDeps } from './prepare.js';
import { runStagePhase, type StageDeps } from './stage.js';
import { resolveRefinementTag, type TurnDeps } from './turn.js';
import { ensureGenerationTerminal, type FinalizeDeps } from './finalize.js';
import { PACKAGE_ROOT } from '../../test-helpers/paths.js';

/** A logger that records instead of writing. */
function fakeLogger(): FastifyBaseLogger & { lines: Array<{ msg: string; obj: unknown }> } {
  const lines: Array<{ msg: string; obj: unknown }> = [];
  const sink = (obj: unknown, msg?: string): void => {
    lines.push({ msg: msg ?? '', obj });
  };
  const log = {
    lines,
    info: sink,
    warn: sink,
    error: sink,
    debug: sink,
    trace: sink,
    fatal: sink,
    silent: sink,
    level: 'info',
    child: () => log,
  } as unknown as FastifyBaseLogger & { lines: Array<{ msg: string; obj: unknown }> };
  return log;
}

/**
 * The finalize hook, as a typed recorder rather than a mock: the assertions
 * below read the FAILURE the sequencer routed, and a `vi.fn()` hands that back
 * as `any` — which is how a test stops checking the thing it is about.
 */
function recorder(opts: { throws?: Error } = {}): {
  seen: RunFailure[];
  finalize: (failure: RunFailure) => Promise<void>;
} {
  const seen: RunFailure[] = [];
  return {
    seen,
    finalize: (failure: RunFailure): Promise<void> => {
      seen.push(failure);
      return opts.throws ? Promise.reject(opts.throws) : Promise.resolve();
    },
  };
}

function ctxFor(opts: { abort?: AbortSignal } = {}): RunContext {
  return createRunContext({
    ids: { projectId: 'p1', runId: 'g1', userId: 'u1' },
    logger: fakeLogger(),
    ...(opts.abort ? { abortSignal: opts.abort } : {}),
  });
}

describe('the run context', () => {
  it('starts with no container, no ports and no phases run', () => {
    const ctx = ctxFor();
    expect(ctx.workspace.containerId).toBeNull();
    expect(ctx.ports).toEqual({ preview: null, mobilePreview: null, backend: null });
    expect(ctx.timings).toEqual([]);
    expect(ctx.failure).toBeNull();
  });

  it('answers one question about cancellation, whichever signal is live', () => {
    const controller = new AbortController();
    const ctx = ctxFor({ abort: controller.signal });
    expect(ctx.cancel.isCancelled()).toBe(false);
    controller.abort();
    expect(ctx.cancel.isCancelled()).toBe(true);
  });

  it('takes a second cancel source — the registry, or a polled Redis flag', () => {
    let stopped = false;
    const ctx = createRunContext({
      ids: { projectId: 'p1', runId: 'g1', userId: 'u1' },
      logger: fakeLogger(),
      isCancelled: () => stopped,
    });
    expect(ctx.cancel.isCancelled()).toBe(false);
    stopped = true;
    expect(ctx.cancel.isCancelled()).toBe(true);
  });
});

describe('a phase failure gets the reason its ending implies', () => {
  it('a run the user stopped is cancelled, in whatever phase it was in', () => {
    const controller = new AbortController();
    controller.abort();
    const ctx = ctxFor({ abort: controller.signal });
    for (const phase of RUN_PHASES) {
      expect(terminationReasonForPhaseFailure(phase, new Error('exec failed'), ctx)).toBe(
        'cancelled',
      );
    }
  });

  it('an AbortError is a cancel even when nothing polled the signal', () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    expect(terminationReasonForPhaseFailure('turn', err)).toBe('cancelled');
  });

  it('a timeout is a timeout, and a lost container is not a build failure', () => {
    expect(terminationReasonForPhaseFailure('gates', new Error('the turn timed out'))).toBe(
      'timed_out',
    );
    expect(
      terminationReasonForPhaseFailure('gates', new Error('container is gone: 404 no such container')),
    ).toBe('container_lost');
  });

  it('anything else is failed — an unknown fault is not filed as a normal outcome', () => {
    expect(terminationReasonForPhaseFailure('boot', new Error('ENOSPC'))).toBe('failed');
    expect(terminationReasonForPhaseFailure('prepare', 'not even an error')).toBe('failed');
  });
});

describe('the orchestrator sequences the phases and records what ran', () => {
  it('records every phase, in the order it ran', async () => {
    const ctx = ctxFor();
    for (const phase of RUN_PHASES) {
      await runPhase(ctx, phase, () => Promise.resolve(phase));
    }
    expect(phasesRun(ctx)).toEqual([...RUN_PHASES]);
    expect(ctx.timings.every((t) => t.ok)).toBe(true);
    expect(ctx.failure).toBeNull();
    expect(terminationReasonFor(ctx, true)).toBe('completed');
  });

  it('records a phase that THREW, with its duration — the most useful number in the run', async () => {
    const ctx = ctxFor();
    await runPhase(ctx, 'prepare', () => Promise.resolve(1));
    await expect(
      runPhase(ctx, 'turn', () => Promise.reject(new Error('opencode died'))),
    ).rejects.toThrow('opencode died');
    expect(phasesRun(ctx)).toEqual(['prepare', 'turn']);
    expect(ctx.timings[1]?.ok).toBe(false);
    expect(ctx.failure?.phase).toBe('turn');
    expect(ctx.failure?.reason).toBe('failed');
  });

  it('the FIRST failure owns the reason — a later phase records its symptom, not the cause', async () => {
    const controller = new AbortController();
    const ctx = ctxFor();
    await expect(
      runPhase(ctx, 'turn', () => Promise.reject(new Error('the turn timed out'))),
    ).rejects.toThrow();
    controller.abort();
    await expect(
      runPhase(ctx, 'gates', () => Promise.reject(new Error('container is gone'))),
    ).rejects.toThrow();
    expect(ctx.failure?.phase).toBe('turn');
    expect(ctx.failure?.reason).toBe('timed_out');
    expect(phasesRun(ctx)).toEqual(['turn', 'gates']);
  });

  it('routes a phase failure to finalize with that reason, then rethrows', async () => {
    const ctx = ctxFor();
    const { seen, finalize } = recorder();
    const ran: RunPhaseName[] = [];

    await expect(
      routePhaseFailureToFinalize(
        ctx,
        async () => {
          for (const phase of RUN_PHASES) {
            await runPhase(ctx, phase, async () => {
              ran.push(phase);
              if (phase === 'gates') throw new Error('clean build never went clean');
              return undefined;
            });
          }
        },
        finalize,
      ),
    ).rejects.toThrow('clean build never went clean');

    // Stopped AT the failing phase: nothing after it ran.
    expect(ran).toEqual(['prepare', 'stage', 'turn', 'gates']);
    expect(phasesRun(ctx)).toEqual(['prepare', 'stage', 'turn', 'gates']);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ phase: 'gates', reason: 'failed' });
  });

  it('routes a STOP during the turn as cancelled, which is what keeps it unbilled', async () => {
    const controller = new AbortController();
    const ctx = ctxFor({ abort: controller.signal });
    const { seen, finalize } = recorder();

    await expect(
      routePhaseFailureToFinalize(
        ctx,
        async () => {
          await runPhase(ctx, 'prepare', () => Promise.resolve(undefined));
          await runPhase(ctx, 'turn', () => {
            controller.abort();
            return Promise.reject(new Error('engine exec ended'));
          });
        },
        finalize,
      ),
    ).rejects.toThrow();

    expect(seen[0]).toMatchObject({ phase: 'turn', reason: 'cancelled' });
  });

  it('attributes a throw from BETWEEN phases to the last phase that ran', async () => {
    const ctx = ctxFor();
    const { seen, finalize } = recorder();
    await expect(
      routePhaseFailureToFinalize(
        ctx,
        async () => {
          await runPhase(ctx, 'prepare', () => Promise.resolve(undefined));
          // the layout decision, the engine routing — real code that sits
          // between two phases and can still throw
          throw new Error('no engine could be resolved');
        },
        finalize,
      ),
    ).rejects.toThrow('no engine could be resolved');
    expect(seen[0]).toMatchObject({ phase: 'prepare', reason: 'failed' });
  });

  it('a failing terminal guarantee never replaces the error the run died of', async () => {
    const ctx = ctxFor();
    const { finalize } = recorder({ throws: new Error('redis is down') });
    await expect(
      routePhaseFailureToFinalize(
        ctx,
        () => runPhase(ctx, 'boot', () => Promise.reject(new Error('dev server never came up'))),
        finalize,
      ),
    ).rejects.toThrow('dev server never came up');
  });

  it('does not call finalize at all when every phase succeeds', async () => {
    const ctx = ctxFor();
    const { seen, finalize } = recorder();
    const out = await routePhaseFailureToFinalize(
      ctx,
      () => runPhase(ctx, 'finalize', () => Promise.resolve('done')),
      finalize,
    );
    expect(out).toBe('done');
    expect(seen).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// PHASE 2 — stage

/**
 * The starter-template stage, driven with nothing but a fake `exec`.
 *
 * This is the test that could not be written before. `stageStarterTemplate` was
 * a private method whose only caller sat 1,200 lines into a function that needs
 * a warm pool, a Docker daemon and an LLM — so the template-choice rules, which
 * are pure, were only ever exercised end to end.
 */
function stageDeps(
  exec: (cmd: string) => Promise<string>,
  restarts?: string[],
): StageDeps {
  const log = fakeLogger();
  return {
    log,
    config: {} as StageDeps['config'],
    // Only `restartOpencode` is ever reached, and only when the stage actually
    // created a repository — every case above leaves this an empty object and
    // proves it by not crashing.
    container: {
      restartOpencode: async (id: string): Promise<boolean> => {
        restarts?.push(id);
        return true;
      },
    } as unknown as StageDeps['container'],
    makeExec: () => exec,
  };
}

const STAGE_RUN = { projectId: 'p1', runId: 'g1' };

describe('the stage phase picks the template the workspace actually needs', () => {
  it('an admin panel gets the database template even on a 3D request, and says so', async () => {
    let seen = '';
    const chunks: string[] = [];
    const ctx = ctxFor();
    const out = await runStagePhase(
      {
        ctx,
        containerId: 'c1',
        engine: 'web',
        outputDir: '/app',
        run: { ...STAGE_RUN, onChunk: (t) => chunks.push(t) },
        motionLevel: '3d',
        adminPanel: true,
      },
      stageDeps((cmd) => {
        seen = cmd;
        return Promise.resolve('STAGED_SOURCE\nMOTION_MARKER=animated\nSTAGE_DONE');
      }),
    );

    // web-crud-db has gsap and no three.js, so the tier is downgraded rather
    // than the content contract being dropped.
    expect(out.template).toBe('web-crud-db');
    expect(out.effective).toBe('animated');
    expect(seen).toContain('/opt/resources/templates/web-crud-db');
    // The read side of the admin contract, without which a published edit can
    // never appear on the site.
    expect(seen).toContain('lib/content.ts');
    expect(chunks.join('')).toContain('downgraded the requested 3D motion');
  });

  it('a 3D request without an admin panel keeps the experience template', async () => {
    const out = await runStagePhase(
      {
        ctx: ctxFor(),
        containerId: 'c1',
        engine: 'web',
        outputDir: '/app',
        run: STAGE_RUN,
        motionLevel: '3d',
      },
      stageDeps(() => Promise.resolve('STAGED_SOURCE\nMOTION_MARKER=3d\nSTAGE_DONE')),
    );
    expect(out.template).toBe('web-experience');
    expect(out.effective).toBe('3d');
  });

  it('reads the tier back OFF DISK, so a resume cannot be told it has a library it never got', async () => {
    const out = await runStagePhase(
      {
        ctx: ctxFor(),
        containerId: 'c1',
        engine: 'web',
        outputDir: '/app',
        run: STAGE_RUN,
        motionLevel: '3d',
      },
      // The workspace already existed and was staged as `standard` long ago.
      stageDeps(() => Promise.resolve('KEPT_EXISTING_SOURCE\nMOTION_MARKER=standard\nSTAGE_DONE')),
    );
    expect(out.stagedSource).toBe(false);
    expect(out.effective).toBe('standard');
  });

  it('publishes the tier the workspace HAS onto the run context, not the one requested', async () => {
    const ctx = ctxFor();
    expect(ctx.intent.motionLevel).toBe('standard');
    await runStagePhase(
      {
        ctx,
        containerId: 'c1',
        engine: 'web',
        outputDir: '/app/website',
        run: STAGE_RUN,
        motionLevel: '3d',
        adminPanel: true,
      },
      stageDeps(() => Promise.resolve('STAGED_SOURCE\nMOTION_MARKER=animated\nSTAGE_DONE')),
    );
    expect(ctx.intent.motionLevel).toBe('animated');
    expect(ctx.workspace.outputDir).toBe('/app/website');
    expect(phasesRun(ctx)).toEqual(['stage']);
  });

  it('fails SAFE: an exec that dies claims no motion library and no staged source', async () => {
    const ctx = ctxFor();
    const out = await runStagePhase(
      {
        ctx,
        containerId: 'c1',
        engine: 'web',
        outputDir: '/app',
        run: STAGE_RUN,
        motionLevel: '3d',
      },
      stageDeps(() => Promise.reject(new Error('exec: container is gone'))),
    );
    // A missing directive costs polish; a false one costs the run.
    expect(out).toEqual({ effective: 'standard', stagedSource: false, template: 'web-experience' });
    // Caught inside the phase, so the phase itself SUCCEEDED — the run is not
    // over, and nothing should be attributed to it.
    expect(ctx.failure).toBeNull();
    expect(ctx.timings[0]?.ok).toBe(true);
  });

  // ── the repository the undo route needs ────────────────────────────────────

  it('makes the workspace a git repository in the SAME exec that stages it', async () => {
    let seen = '';
    await runStagePhase(
      {
        ctx: ctxFor(),
        containerId: 'c1',
        engine: 'web',
        outputDir: '/app',
        run: STAGE_RUN,
      },
      stageDeps((cmd) => {
        seen = cmd;
        return Promise.resolve('STAGED_SOURCE\nGIT_INITIALISED\nMOTION_MARKER=standard\nSTAGE_DONE');
      }),
    );
    // One exec. The round trip is the expensive part, and nothing between the
    // copy and the commit could decide differently.
    expect(seen).toContain('/opt/resources/templates/web-blank');
    expect(seen).toContain('init -q "/app"');
    expect(seen).toContain('/app/.gitignore');
    // AFTER the template copy, or the commit is of an empty directory.
    expect(seen.indexOf('init -q "/app"')).toBeGreaterThan(seen.indexOf('/opt/resources/templates'));
  });

  // `project.vcs` is resolved once per instance and cached, and a warm
  // container resolved it against an empty /app long before this ran. Without
  // the restart the agent goes on believing this is not a repository and goes
  // on refusing to snapshot — which is undo answering 200 and moving nothing,
  // for the whole life of the workspace.
  it('restarts the agent so it re-reads what kind of project this is', async () => {
    const restarts: string[] = [];
    await runStagePhase(
      { ctx: ctxFor(), containerId: 'c1', engine: 'web', outputDir: '/app', run: STAGE_RUN },
      stageDeps(
        () => Promise.resolve('STAGED_SOURCE\nGIT_INITIALISED\nMOTION_MARKER=standard\nSTAGE_DONE'),
        restarts,
      ),
    );
    expect(restarts).toEqual(['c1']);
  });

  it('leaves a workspace that is already a repository alone', async () => {
    const restarts: string[] = [];
    await runStagePhase(
      { ctx: ctxFor(), containerId: 'c1', engine: 'web', outputDir: '/app', run: STAGE_RUN },
      stageDeps(
        // What an IMPORTED workspace answers: the clone's own history is
        // already there and it is the user's.
        () => Promise.resolve('KEPT_EXISTING_SOURCE\nGIT_ALREADY_A_REPO\nMOTION_MARKER=standard\nSTAGE_DONE'),
        restarts,
      ),
    );
    expect(restarts).toEqual([]);
  });

  it('does not fail the stage when git is not there to run', async () => {
    const out = await runStagePhase(
      { ctx: ctxFor(), containerId: 'c1', engine: 'web', outputDir: '/app', run: STAGE_RUN },
      stageDeps(() =>
        Promise.resolve('STAGED_SOURCE\nGIT_INIT_FAILED\nMOTION_MARKER=standard\nSTAGE_DONE'),
      ),
    );
    // A workspace with a dev server and no undo is worth strictly more than no
    // workspace at all.
    expect(out.stagedSource).toBe(true);
    expect(out.template).toBe('web-blank');
  });

  it('a mobile lane is always standard, whatever the request said', async () => {
    const out = await runStagePhase(
      {
        ctx: ctxFor(),
        containerId: 'c1',
        engine: 'mobile',
        outputDir: '/app/mobile-app',
        run: STAGE_RUN,
        motionLevel: '3d',
      },
      stageDeps(() => Promise.resolve('STAGED_SOURCE\nMOTION_MARKER=3d\nSTAGE_DONE')),
    );
    expect(out.template).toBe('mobile-expo');
    expect(out.effective).toBe('standard');
  });
});

// ---------------------------------------------------------------------------
// PHASE 1 — prepare

describe('the prepare phase', () => {
  it('refuses to run without a warm pool, and the run records WHERE it died', async () => {
    const ctx = ctxFor();
    const deps = {
      attachmentService: undefined,
      config: {} as PrepareDeps['config'],
      container: {} as PrepareDeps['container'],
      figma: undefined,
      log: fakeLogger(),
      makeExec: () => () => Promise.resolve(''),
      redis: {} as PrepareDeps['redis'],
      warmPool: undefined,
    } satisfies PrepareDeps;

    await expect(
      runPreparePhase(
        {
          ctx,
          spec: { projectId: 'p1', userId: 'u1', runId: 'g1' },
          figmaFaithfulHome: false,
        },
        deps,
      ),
    ).rejects.toThrow('warm pool not configured');

    expect(phasesRun(ctx)).toEqual(['prepare']);
    expect(ctx.failure).toMatchObject({ phase: 'prepare', reason: 'failed' });
    // Nothing was claimed, and the context still says so.
    expect(ctx.workspace.containerId).toBeNull();
  });

  it('takes FIGMA_FAITHFUL_HOME as a parameter, not from the environment', () => {
    // The phase has no `process.env` read of its own — the flag is on its input,
    // which is what makes the case above testable without setting one.
    const src = readFileSync(join(PACKAGE_ROOT, 'src/services/run/prepare.ts'), 'utf8');
    // The prose above mentions it; no line of CODE reads one.
    expect(src).not.toContain('process.env.');
    expect(src).toContain('figmaFaithfulHome');
  });
});

// ---------------------------------------------------------------------------
// PHASE 3 — turn

describe('the turn phase latches one is_refinement tag per generation', () => {
  /**
   * The ledger tag every row of one generation must share. It used to be
   * inferred PER TURN from "does this project already have a persisted session?"
   * — which is wrong in a way that is invisible until you read the ledger, since
   * the BUILD turn of a fresh generation persists a session id and every later
   * turn of that same generation read it back and called itself a refinement.
   */
  function tagDeps(): TurnDeps {
    return {
      config: {} as TurnDeps['config'],
      generationRefinementTag: new Map<string, boolean>(),
      llmUsage: undefined,
      log: fakeLogger(),
      projectsRepo: undefined,
    };
  }

  it('what the caller STATED wins, and is remembered for the rest of the generation', () => {
    const deps = tagDeps();
    expect(resolveRefinementTag(deps, 'g1', true, null)).toBe(true);
    // A later repair turn of the SAME generation asks with no opinion and a
    // session id the build turn has since persisted. It is still one build.
    expect(resolveRefinementTag(deps, 'g1', undefined, 'ses_written_by_the_build_turn')).toBe(true);
  });

  it('a fresh generation stays a build across every later turn', () => {
    const deps = tagDeps();
    expect(resolveRefinementTag(deps, 'g2', false, null)).toBe(false);
    expect(resolveRefinementTag(deps, 'g2', undefined, 'ses_abc')).toBe(false);
    expect(resolveRefinementTag(deps, 'g2', undefined, 'ses_abc')).toBe(false);
  });

  it('falls back to the session heuristic only BEFORE the generation has latched', () => {
    const deps = tagDeps();
    expect(resolveRefinementTag(deps, 'g3', undefined, 'ses_from_a_previous_run')).toBe(true);
    expect(resolveRefinementTag(deps, 'g4', undefined, null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// PHASE 6 — finalize

describe('the finalize phase always reports, and reports once', () => {
  function finalizeDeps(latch: Set<string>): {
    deps: FinalizeDeps;
    flushed: string[];
    lines: Array<{ msg: string; obj: unknown }>;
  } {
    const flushed: string[] = [];
    const log = fakeLogger();
    const deps = {
      bootPreviewBestEffort: (() => Promise.resolve(null)) as FinalizeDeps['bootPreviewBestEffort'],
      config: {} as FinalizeDeps['config'],
      container: {} as FinalizeDeps['container'],
      deferUnbootableLatch: (() => Promise.resolve(false)) as FinalizeDeps['deferUnbootableLatch'],
      failUnbootableWorkspace: (() =>
        Promise.resolve()) as FinalizeDeps['failUnbootableWorkspace'],
      figma: undefined,
      generationRefinementTag: new Map<string, boolean>(),
      llmUsage: {
        // The recorder drain, observed: a terminal line written before the
        // ledger is flushed reports numbers the run had not finished spending.
        insertCallEvents: (rows: unknown[]) => {
          flushed.push(`rows:${rows.length}`);
          return Promise.resolve();
        },
        getGenerationTotals: () => Promise.resolve({ hasData: false }),
      } as unknown as FinalizeDeps['llmUsage'],
      log,
      makeExec: () => () => Promise.resolve(''),
      pipelineSideCalls: new Map(),
      storage: {} as FinalizeDeps['storage'],
      terminalEmitted: latch,
    } satisfies FinalizeDeps;
    return { deps, flushed, lines: log.lines };
  }

  it('emits a terminal line when nothing else did', async () => {
    const latch = new Set<string>();
    const { deps, lines } = finalizeDeps(latch);
    await ensureGenerationTerminal(deps, {
      projectId: 'p1',
      runId: 'g1',
      userId: 'u1',
      reason: 'failed',
      startedAt: Date.now() - 1000,
    });
    expect(lines.some((l) => l.msg === 'generation_terminal')).toBe(true);
  });

  it('is a NO-OP once the pipeline has emitted — the latch, not a second line', async () => {
    const latch = new Set<string>(['g1']);
    const { deps, lines, flushed } = finalizeDeps(latch);
    await ensureGenerationTerminal(deps, {
      projectId: 'p1',
      runId: 'g1',
      userId: 'u1',
      reason: 'failed',
      startedAt: Date.now(),
    });
    expect(lines.some((l) => l.msg === 'generation_terminal')).toBe(false);
    expect(flushed).toEqual([]);
  });

  it('never lets its own failure become the failure of the run', async () => {
    const latch = new Set<string>();
    const { deps } = finalizeDeps(latch);
    const broken = {
      ...deps,
      llmUsage: {
        insertCallEvents: () => Promise.reject(new Error('postgres is down')),
        getGenerationTotals: () => Promise.reject(new Error('postgres is down')),
      } as unknown as FinalizeDeps['llmUsage'],
    } satisfies FinalizeDeps;
    // Called from a `finally`. Throwing here would replace whatever the run
    // actually died of with a database error.
    await expect(
      ensureGenerationTerminal(broken, {
        projectId: 'p1',
        runId: 'g9',
        userId: 'u1',
        reason: 'failed',
        startedAt: Date.now(),
      }),
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// the shape of the decomposition itself

describe('every phase module is a phase module', () => {
  const RUN_DIR = join(PACKAGE_ROOT, 'src/services/run');
  const PHASE_FILES = [
    'prepare.ts',
    'stage.ts',
    'turn.ts',
    'gates.ts',
    'gates-scan.ts',
    'boot.ts',
    'finalize.ts',
  ];

  it('declares its dependencies as a Pick of the pipeline, not by hand', () => {
    // A hand-written dependency interface is a second copy of a signature, and
    // the copy is the one that goes stale. A `Pick` is checked against the real
    // member, so a phase that reaches for something it did not declare does not
    // compile.
    for (const file of PHASE_FILES) {
      const src = readFileSync(join(RUN_DIR, file), 'utf8');
      expect(src, file).toMatch(/export type \w+Deps = Pick<\s*\n\s*SandboxPipelineService,/);
    }
  });

  it('reads no environment of its own', () => {
    // Every env-derived input a phase needs arrives as a parameter:
    // `figmaFaithfulHome` on prepare and finalize, `previewBudgets` on boot.
    // A phase that reads `process.env` is a phase you cannot test without
    // setting one, and `pipeline.service.ts` is the file that holds the
    // exemption for reading it.
    for (const file of PHASE_FILES) {
      // Template literals are excluded on purpose: `PARTIAL_API_CLIENT_SOURCE`
      // in stage.ts is TypeScript for the user's generated app, and
      // `process.env.NEXT_PUBLIC_API_URL` is exactly right in that file. What
      // this pins is that no line OUR code executes reads one.
      const src = readFileSync(join(RUN_DIR, file), 'utf8').replace(/`(?:[^`\\]|\\[\s\S])*`/g, '``');
      expect(src, file).not.toContain('process.env.');
    }
  });

  it('keeps EVERY module under the thousand-line ceiling this task set', () => {
    // The directory, not a list: a ceiling you have to remember to add a file to
    // is a ceiling that stops holding the first time someone forgets. This is
    // the property the whole task is about - `pipeline.service.ts` was 15,213
    // lines, and no single reason it got there was ever a bad one.
    const files = readdirSync(RUN_DIR).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(15);
    for (const file of files) {
      const lines = readFileSync(join(RUN_DIR, file), 'utf8').split('\n').length;
      expect(lines, `${file} is ${lines} lines`).toBeLessThanOrEqual(1000);
    }
  });
});
