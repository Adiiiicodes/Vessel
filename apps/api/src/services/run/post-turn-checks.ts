// What the host checks after an IDE thread turn — cheap, deterministic, no model.
//
// A thread turn used to end with no host-side check at all: the gates belong to
// the one-shot generation pipeline. The harness now typechecks and builds before
// it stops, which covers "does it compile". What it cannot see is the RUNNING
// app and a few defects that compile fine:
//
//   page-sweep               every declared page, requested from the live preview
//   page-regression          a page that existed before the turn and is gone
//   nested-form, unguarded-action-result, unicode-escape
//                            (sandbox/gates/source-checks.gate.ts)
//
// This module only MEASURES. It runs no repair turn and writes nothing to the
// workspace; the caller decides what a finding is worth (feed it to the next
// turn, show it, ignore it). Two promises it keeps so a caller can await it on
// the turn's own path: it never throws, and it returns within
// POST_TURN_CHECKS_BUDGET_MS whatever the container is doing.

import { CONTAINER_PREVIEW_PORT } from '../sandbox/container-launcher.js';
import { scrubbedShell } from '../sandbox/exec-env.js';
import { formatFinding, type Finding, type GateContext } from '../sandbox/gates/gate.js';
import {
  DEFAULT_PAGE_SWEEP,
  declaredPagesCommand,
  fetchTenantPage,
  lostPages,
  pageSet,
  pageSweepApplies,
  sweepWorkspacePages,
  type PageSweepPlan,
} from '../sandbox/gates/page-sweep.gate.js';
import {
  SOURCE_CHECK_IDS,
  runSourceChecks,
  sourceChecksGate,
} from '../sandbox/gates/source-checks.gate.js';
import type { StackDetection } from '../sandbox/stack-detector.js';
import { WORKSPACE_USER } from '../sandbox/workspace-user.js';

/**
 * The whole call, every check together.
 *
 * The user is waiting on the turn's reply, so this is a ceiling a person will
 * sit through, not what the checks would like: the sweep's own budget (60 s)
 * plus one slow request still in flight when it ends (15 s) plus the stack
 * detection and the two scans in front of it. The sweep is handed what is LEFT
 * of this when it starts (see SWEEP_TAIL_MS), so a slow preamble shortens the
 * sweep instead of pushing it past the deadline. A check still running at the
 * deadline is reported `skipped`, never as passed.
 */
export const POST_TURN_CHECKS_BUDGET_MS = 90_000;

/** One page request. The same ceiling `run/gates.ts` gives its route probe: a cold `next dev` route compile fits, a hung one does not. */
const PAGE_REQUEST_TIMEOUT_MS = 15_000;

/**
 * How long the sweep can run past its own budget: the budget is checked between
 * requests, so one request that started just inside it runs to its timeout,
 * plus a moment to write the verdict down.
 */
const SWEEP_TAIL_MS = PAGE_REQUEST_TIMEOUT_MS + 2_000;

/** Lost pages reported. Past a dozen the message is "the app was restructured", and the list no longer helps. */
const MAX_LOST_PAGES_REPORTED = 12;

/** Where a thread turn's workspace lives in the container (`THREAD_WORK_DIR`). */
const DEFAULT_WORK_DIR = '/app';

export type PostTurnCheck =
  | 'page-sweep'
  | 'page-regression'
  | 'nested-form'
  | 'unguarded-action-result'
  | 'unicode-escape';

const ALL_CHECKS: readonly PostTurnCheck[] = ['page-sweep', 'page-regression', ...SOURCE_CHECK_IDS];

/**
 * `error`: the app is broken in a way a user will hit. `advisory`: worth
 * telling the model or the user, not worth blocking on — either cosmetic, or a
 * heuristic that cannot know what the user asked for.
 */
const SEVERITY: Record<PostTurnCheck, 'error' | 'advisory'> = {
  'page-sweep': 'error',
  'nested-form': 'error',
  'unguarded-action-result': 'error',
  'unicode-escape': 'advisory',
  // HEURISTIC. An earlier version keyed this off a plan the user confirmed, so
  // a lost page was always a defect there. Vessel has no such plan: a turn that was ASKED to
  // remove or rename a page loses it on purpose. The check cannot tell, so it
  // only reports the routes and the caller — who has the prompt — decides.
  'page-regression': 'advisory',
};

export interface PostTurnFinding {
  check: PostTurnCheck;
  severity: 'error' | 'advisory';
  message: string;
  route?: string | undefined;
  file?: string | undefined;
}

export interface PostTurnChecksResult {
  /** Checks that executed and have a verdict (findings or none). */
  ran: PostTurnCheck[];
  findings: PostTurnFinding[];
  /**
   * Checks that did NOT give a verdict, and why. A check can be in `ran` and
   * here at once when it ran on part of its input (a sweep that could not name
   * a URL for a dynamic route): the reason then starts with `partial:`.
   */
  skipped: Array<{ check: PostTurnCheck; reason: string }>;
}

/**
 * What the checks reach for. Structural, so a turn can pass the container
 * service it already holds plus two methods of `fastify.sandboxPipeline`.
 */
export interface PostTurnChecksDeps {
  log: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
  };
  container: {
    getContainerEndpoints(containerId: string): Promise<{ host: string } | null>;
  };
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
  detectWorkspaceStack(
    exec: (cmd: string) => Promise<string>,
    workDir: string,
  ): Promise<StackDetection | null>;
  /** Test seams. */
  fetchImpl?: typeof fetch | undefined;
  budgetMs?: number | undefined;
  sweepPlan?: PageSweepPlan | undefined;
}

export interface PostTurnChecksInput {
  workspaceId: string;
  containerId: string;
  /** From `capturePagesBeforeTurn`. Absent or null ⇒ the no-regression check is skipped. */
  pagesBefore?: readonly string[] | null | undefined;
  workDir?: string | undefined;
  /** The turn's own abort: Stop ends the checks too. */
  abortSignal?: AbortSignal | undefined;
}

/**
 * Every exec here reads tenant-written source or runs the tenant's own
 * `typescript`, so it runs as the workspace user with the secrets unset. The
 * pipeline's `makeExec` already scrubs; scrubbing again costs one `unset` and
 * means a caller that hands in a different exec cannot leak the provider key.
 */
function workspaceExec(deps: PostTurnChecksDeps, containerId: string): (cmd: string) => Promise<string> {
  const exec = deps.makeExec(containerId, WORKSPACE_USER);
  return (cmd) => exec(scrubbedShell(cmd));
}

/**
 * The pages the workspace declares right now — call BEFORE the agent runs and
 * hand the result to `runPostTurnChecks` as `pagesBefore`.
 *
 * `null` when the list could not be read; the no-regression check is then
 * skipped rather than run against a baseline nobody has. Never throws.
 */
export async function capturePagesBeforeTurn(
  deps: Pick<PostTurnChecksDeps, 'makeExec' | 'log'>,
  input: { workspaceId: string; containerId: string; workDir?: string | undefined },
): Promise<string[] | null> {
  try {
    const exec = deps.makeExec(input.containerId, WORKSPACE_USER);
    const out = await exec(scrubbedShell(declaredPagesCommand(input.workDir ?? DEFAULT_WORK_DIR)));
    return pageSet(out.split('\n'));
  } catch (err) {
    deps.log.warn({ err, workspaceId: input.workspaceId }, 'post_turn_page_baseline_failed');
    return null;
  }
}

export async function runPostTurnChecks(
  deps: PostTurnChecksDeps,
  input: PostTurnChecksInput,
): Promise<PostTurnChecksResult> {
  const started = Date.now();
  const result: PostTurnChecksResult = { ran: [], findings: [], skipped: [] };
  const settled = new Set<PostTurnCheck>();
  // After the deadline the work below may still be running. `closed` stops it
  // from writing into a result the caller has already been given.
  let closed = false;
  const ran = (check: PostTurnCheck): void => {
    if (closed) return;
    settled.add(check);
    result.ran.push(check);
  };
  const skip = (check: PostTurnCheck, reason: string): void => {
    if (closed) return;
    settled.add(check);
    result.skipped.push({ check, reason });
  };
  const find = (check: PostTurnCheck, message: string, at: { route?: string; file?: string } = {}): void => {
    if (closed) return;
    result.findings.push({ check, severity: SEVERITY[check], message, ...at });
  };

  const reportPage = (f: Finding): void => find('page-sweep', f.message, f.file ? { route: f.file } : {});
  // What the sweep has established so far. Read at the deadline: a sweep that
  // is cut off has still seen real 500s, and "nothing was checked" would hide
  // them on exactly the slow, cold apps most likely to have a broken page.
  const sweepFound: Finding[] = [];

  const abort = new AbortController();
  const onAbort = (): void => abort.abort();
  if (input.abortSignal?.aborted) abort.abort();
  else input.abortSignal?.addEventListener('abort', onAbort, { once: true });

  const work = async (): Promise<void> => {
    const workDir = input.workDir ?? DEFAULT_WORK_DIR;
    const exec = workspaceExec(deps, input.containerId);
    const detection = await deps.detectWorkspaceStack(exec, workDir).catch(() => null);
    // `unknown` means the snapshot told us nothing. A check that guesses the
    // stack from nothing reports on a project it has not identified.
    if (!detection || detection.stack === 'unknown') {
      for (const check of ALL_CHECKS) skip(check, 'the workspace could not be identified');
      return;
    }
    const recipe = detection.verification;
    const ctx: GateContext = { workDir, exec, recipe, abortSignal: abort.signal };

    const source = async (): Promise<void> => {
      if (!sourceChecksGate.applies(recipe)) {
        for (const check of SOURCE_CHECK_IDS) skip(check, `not checked on a ${recipe.stack} project`);
        return;
      }
      const res = await runSourceChecks(ctx);
      for (const check of SOURCE_CHECK_IDS) {
        const outcome = res.checks[check];
        if (outcome.status === 'skipped') {
          skip(check, outcome.reason ?? 'could not run');
          continue;
        }
        ran(check);
        for (const f of outcome.findings) find(check, formatFinding(f), f.file ? { file: f.file } : {});
        if (res.inconclusive) skip(check, 'partial: some source files could not be read or parsed');
      }
    };

    const pages = async (): Promise<void> => {
      if (!pageSweepApplies(recipe)) {
        const reason = `only Next.js App Router workspaces are understood (this is ${recipe.stack})`;
        skip('page-sweep', reason);
        skip('page-regression', reason);
        return;
      }
      let pagePaths: string[];
      try {
        pagePaths = (await exec(declaredPagesCommand(workDir))).split('\n');
      } catch {
        skip('page-sweep', 'the page files could not be listed');
        skip('page-regression', 'the page files could not be listed');
        return;
      }

      // No network, so it is settled before the sweep starts and survives a
      // sweep that runs out of time.
      const lost = input.pagesBefore ? lostPages(input.pagesBefore, pageSet(pagePaths)) : null;
      if (!input.pagesBefore) skip('page-regression', 'no page list was captured before the turn');
      else if (lost === null) skip('page-regression', 'no App Router pages to compare, before or after the turn');
      else {
        ran('page-regression');
        for (const route of lost.slice(0, MAX_LOST_PAGES_REPORTED)) {
          find(
            'page-regression',
            `${route} existed before this turn and is gone. If the request asked to remove or rename it, ` +
              'this is expected; otherwise restore the page at its original path.',
            { route },
          );
        }
      }

      const endpoints = await deps.container.getContainerEndpoints(input.containerId).catch(() => null);
      if (!endpoints?.host) {
        skip('page-sweep', 'the container has no reachable address — no preview is up');
        return;
      }
      // Sandboxes publish no host ports: the preview is the container's bridge
      // IP on the fixed in-container port. Loopback only comes back under the
      // local-dev host-port mode, where 127.0.0.1:3000 is not the tenant's app
      // at all — it can be this API. Sweeping it would report our own routes.
      if (endpoints.host === '127.0.0.1' || endpoints.host === 'localhost' || endpoints.host === '::1') {
        skip('page-sweep', 'the preview is not reachable by container address in host-port mode');
        return;
      }
      const origin = `http://${endpoints.host}:${CONTAINER_PREVIEW_PORT}`;
      // The sweep's clock starts HERE, after the stack detection and the find,
      // both of which can take seconds on a busy container. Its budget is cut to
      // what is left of ours, less the tail it can overrun by — otherwise the
      // outer deadline fires on a sweep that was still inside its own budget.
      // (When less than two tails are left, it gets half: a short sweep that
      // ends on its own still says which pages it did not reach.)
      const plan = deps.sweepPlan ?? DEFAULT_PAGE_SWEEP;
      const left = (deps.budgetMs ?? POST_TURN_CHECKS_BUDGET_MS) - (Date.now() - started);
      const budgetMs = Math.max(0, Math.min(plan.budgetMs, left - Math.min(SWEEP_TAIL_MS, left / 2)));
      const res = await sweepWorkspacePages(
        {
          ...ctx,
          probe: (path) =>
            fetchTenantPage(origin, path, {
              timeoutMs: PAGE_REQUEST_TIMEOUT_MS,
              signal: abort.signal,
              fetchImpl: deps.fetchImpl,
            }),
        },
        { pagePaths, plan: { ...plan, budgetMs }, onFinding: (f) => sweepFound.push(f) },
      );
      if (res.status === 'skipped') {
        skip('page-sweep', res.skippedReason ?? 'could not run');
        return;
      }
      ran('page-sweep');
      for (const f of res.findings) reportPage(f);
      const sweep = res.sweep;
      if (sweep && sweep.skippedDynamic.length > 0) {
        skip('page-sweep', `partial: no page links to ${sweep.skippedDynamic.join(', ')}, so there was no URL to request`);
      }
      if (sweep && (sweep.budgetExhausted || sweep.unanswered.length > 0)) {
        skip(
          'page-sweep',
          `partial: ${sweep.unanswered.length} page(s) did not answer` +
            (sweep.budgetExhausted ? ' and the time budget ran out with pages still queued' : ''),
        );
      }
    };

    // allSettled: one check throwing must not take the other's verdict with it.
    await Promise.allSettled([source(), pages()]);
  };

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(() => resolve('deadline'), deps.budgetMs ?? POST_TURN_CHECKS_BUDGET_MS);
  });
  const outcome = await Promise.race([
    work().then(
      () => 'done' as const,
      (err: unknown) => {
        deps.log.warn({ err, workspaceId: input.workspaceId }, 'post_turn_checks_failed');
        return 'done' as const;
      },
    ),
    deadline,
  ]);
  clearTimeout(timer);
  input.abortSignal?.removeEventListener('abort', onAbort);

  const cancelled = input.abortSignal?.aborted === true;
  if (outcome === 'deadline' && !cancelled && !settled.has('page-sweep') && sweepFound.length > 0) {
    ran('page-sweep');
    for (const f of sweepFound) reportPage(f);
    skip('page-sweep', 'partial: the post-turn time budget ran out before every page was requested');
  }
  for (const check of ALL_CHECKS) {
    if (settled.has(check)) continue;
    skip(
      check,
      cancelled
        ? 'the turn was cancelled'
        : outcome === 'deadline'
          ? 'the post-turn time budget ran out'
          : 'the check failed to run',
    );
  }
  closed = true;
  // Stop the requests still in flight; nobody is waiting for them.
  abort.abort();

  deps.log.info(
    {
      workspaceId: input.workspaceId,
      containerId: input.containerId,
      ran: result.ran,
      skipped: result.skipped,
      findings: result.findings.length,
      errors: result.findings.filter((f) => f.severity === 'error').length,
      timedOut: outcome === 'deadline',
      ms: Date.now() - started,
    },
    'post_turn_checks',
  );
  return result;
}
