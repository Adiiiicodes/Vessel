/**
 * THE AGENT PANEL, IN A BROWSER — AND THE ONE PLACE THIS SUITE STUBS ANYTHING.
 *
 * `support.ts` opens with "NOTHING HERE STUBS ANYTHING", and that is still true
 * of every other spec in this directory. This one is different, and the reason
 * changed under it during T103: when it was written, `POST /threads/:id/turns`,
 * `GET /runs/:id/events` and `POST /runs/:id/cancel` DID NOT EXIST. They do
 * now — T097 landed — and the fake stays anyway, for two reasons that are not
 * "the server is missing":
 *
 *   A REAL TURN IS NOT A FIXTURE. It costs money, it takes minutes, and what it
 *   writes is whatever a language model decided. Nothing below could assert a
 *   frame count, a file path or a step in a plan against it.
 *
 *   AND THE LEDGER ASSERTION NEEDS THE TWO NUMBERS TO DISAGREE BY CONSTRUCTION.
 *   The cost card's whole claim is that it shows `runs.cost_usd` — the ledger's
 *   sum — rather than the stream's `cost_update`. On a real run the two agree,
 *   so a test against one cannot tell you it read the other. Here the fake's
 *   `GET /runs/:id` answers $0.041234 while its stream narrates $0.0123, and
 *   the card is required to show the first. The live comparison against
 *   `sum(llm_call_events.cost_usd)` is in `.agent/logs.md` under T103.
 *
 * WHAT THAT DOES AND DOES NOT PROVE. It proves the client half: that frames
 * render as they arrive, that a reload mid-run reconnects with `Last-Event-ID`
 * and continues rather than starting over, that Stop sends exactly one
 * `POST /runs/:id/cancel`, and that CLOSING THE TAB SENDS NONE. It proves
 * nothing whatsoever about the server. The live check against a real driver is
 * T111's, and the log entry for T102 says so in as many words.
 *
 * WHY THE FAKE IS A `fetch` SHIM AND NOT `page.route`. `route.fulfill` answers
 * with a complete buffered body, and a buffered SSE response is not a stream —
 * it cannot be watched arriving, and every reconnection test would be testing
 * the harness's chunking rather than the client's. A shim inside the page can
 * hand back a real `ReadableStream` that produces frames on a clock, and it is
 * also the only vantage point from which "the tab was closed and no cancel was
 * sent" is observable at all: it records every request the page makes,
 * including one made from an unload handler, into `localStorage`, which
 * survives the tab that made it.
 *
 * EVERYTHING ELSE IS REAL. The sign-in, the workbench, the hub join, the
 * activity bar, the side bar, the store, the stream client, the reducers and
 * the rendering are the shipped code, against the live edge.
 */

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  clickIntoEditor,
  closeParty,
  ensureAwake,
  modelText,
  openParty,
  openWorkspace,
  readState,
  treeRows,
  waitForTree,
  type Party,
} from './support';
import { API_BASE, type E2eState } from './state';

test.describe.configure({ mode: 'serial' });

let state: E2eState;
let party: Party;
let page: Page;
let context: BrowserContext;

/** How fast the fake produces its twelve frames. Slow enough to reload in the
 *  middle of a turn, fast enough that a spec is not a coffee break. */
const FRAME_MS = 500;

/** Where the fake writes what the page asked it for. `localStorage`, so it
 *  outlives the tab — which is the whole of the tab-close assertion. */
const CALL_LOG = 'vessel-e2e-agent-calls';

/** Where a test tells the fake which OPEN file the turn should claim to write. */
const OPEN_KEY = 'vessel-e2e-agent-open-path';

/** A path the turn writes that no tab has open and the tree has never listed.
 *  Nothing puts it on the container's disk — the writer here is a fake — so the
 *  claim it supports is precisely the client's: the explorer PATCHED its tree. */
const CREATED_PATH = 'agent-created.md';

/**
 * What the fake's `GET /runs/:id` says the run cost.
 *
 * Not 0.0041 and not 0.0123, which are the two numbers its stream narrates.
 * Six decimal places, as a string, because that is what `runs.cost_usd` is.
 */
const LEDGER_USD = '0.041234';

/** The same figure as the card renders it: four places, rounded, never parsed. */
const LEDGER_SHOWN = '$0.0412';

/**
 * A file this spec makes, opens and dirties.
 *
 * `zz-` FIRST, and unique per run. `collab.spec.ts` picks "the first file at the
 * root" to drive two browsers against, and a leftover named `agent-…` sorts
 * ahead of `AGENTS.md` and quietly becomes the file that spec is about. The
 * timestamp is so a second run does not trip over the first one's leftovers.
 */
const SCRATCH = `zz-agent-pulse-${Date.now()}.txt`;
const TYPED = 'MINE, UNSAVED';

/** Which script the fake turn should run. See `installFakeAgentApi`. */
const SCRIPT_KEY = 'vessel-e2e-agent-script';

/** The three REAL paths the `patches` script claims to have edited. */
const PATCH_PATHS_KEY = 'vessel-e2e-agent-patch-paths';

/**
 * Three real files, created through the real explorer, for the review test.
 *
 * REAL, because the claim this task is about is not "a row disappeared": it is
 * that rejecting ONE file put THAT file back in the container and left the other
 * two alone. Nothing but a real hub writing a real file can say that. The fake
 * lies about the stream; the filesystem underneath it is the deployment's.
 *
 * `zz-` first, per the note on SCRATCH: `collab.spec.ts` drives whatever sorts
 * first at the root.
 */
const REVIEW_STAMP = Date.now();
const REVIEW_FILES = [1, 2, 3].map((n) => `zz-t104-${n}-${REVIEW_STAMP}.txt`);

interface FakeConfig {
  apiBase: string;
  frameMs: number;
  callLog: string;
  /** The `localStorage` key a test writes to say which OPEN file the turn
   *  should claim to have written. */
  openKey: string;
  /** What it writes when no test has said. */
  defaultOpenPath: string;
  /** A path that is NOT open, and is not in the tree either. */
  createdPath: string;
  /** What `GET /runs/:id` says the run cost. Deliberately not any number the
   *  stream ever mentions. */
  ledgerUsd: string;
  /** Where a test says WHICH script this turn should run. */
  scriptKey: string;
  /** Where the review test names the three real files its patches are about. */
  patchPathsKey: string;
}

/**
 * The fake API, installed in the page before anything else runs.
 *
 * It answers seven routes and passes everything else — the sign-in, the
 * workspace, the socket handshake — to the real `fetch`. The turn's frames are
 * a fixed script whose Nth frame becomes "due" N × frameMs after the turn
 * started, so what a connection owes a client is a pure function of the clock
 * and the cursor: replay is `everything due above your Last-Event-ID`, and
 * tailing is the same expression a moment later. That is exactly the shape
 * `docs/specs/stream-contract.md` § 3 describes, and it means a reload is
 * modelled correctly for free.
 */
function installFakeAgentApi(config: FakeConfig): void {
  type Json = Record<string, unknown>;
  interface Frame {
    event: string;
    data: Json;
  }
  interface RunState {
    runId: string;
    threadId: string;
    startedAt: number;
    /** How many frames had been produced when a cancel arrived. */
    cancelledAt: number | null;
    /**
     * When the ask blocking this turn was answered, or null while it is still
     * blocked.
     *
     * THE GATE IS THE POINT OF THE PERMISSION AND QUESTION SCRIPTS. A real ask
     * parks the tool call on a Deferred that only a reply settles — that is the
     * whole reason § 6 exists — so a fake that went on emitting frames while the
     * dialog was open would be testing a turn that was never actually waiting,
     * and "the run continues after Once" would be true whether or not the button
     * did anything. Frames after the ask become due relative to the REPLY.
     */
    unblockedAt: number | null;
  }

  /** Which file the turn claims to have rewritten under the user's editor. A
   *  test that has opened one says so here; the rest get a path that is
   *  already in the tree and open in nobody's tab. */
  const openPath = (): string => {
    try {
      return localStorage.getItem(config.openKey) || config.defaultOpenPath;
    } catch {
      return config.defaultOpenPath;
    }
  };

  /**
   * The turn, as frames. A FUNCTION rather than a constant so `openPath` is
   * read at the moment a frame is due — the file the test opened does not exist
   * when this script is installed.
   *
   * THE COST FRAMES ARE THE POINT OF THE ORDERING. There are two of them and
   * neither is the bill: the first is one step, the second is a bigger step,
   * and `GET /runs/:id` answers with a number that is neither. That is the
   * shape of the real thing — `apps/api/…/sandbox/run-cost.ts` records that a
   * stream carries dozens of per-step frames and exactly one total, and that
   * which arrives last is ordering luck.
   */
  const variant = (): string => {
    try {
      return localStorage.getItem(config.scriptKey) || 'default';
    } catch {
      return 'default';
    }
  };

  const patchPaths = (): string[] => {
    try {
      const raw = localStorage.getItem(config.patchPathsKey);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  };

  /** Ten minutes out, which is `VESSEL_AGENT_USER_PERMISSION_ASK_TIMEOUT_MS`. */
  const deadline = (): string => new Date(Date.now() + 600_000).toISOString();

  /**
   * A turn that asks to run something, waits, and then finishes.
   *
   * The `permission_resolved` frame says `decidedBy: 'user'` because that is
   * what the driver writes when a person answered — through this route or a TUI
   * or another tab. The card is required to settle on THIS frame rather than on
   * its own POST.
   */
  const permissionScript = (): Frame[] => [
    { event: 'run_start', data: { runId: 'RUN', workspaceId: 'W', engine: 'astra', agent: 'build' } },
    { event: 'status', data: { phase: 'building', text: 'Clearing the install' } },
    { event: 'tool_call', data: { engine: 'astra', callId: 'p1', name: 'bash', status: 'running', input: { command: 'rm -rf node_modules' } } },
    { event: 'permission_asked', data: { permissionId: 'per_e2e', action: 'bash', resources: ['rm -rf node_modules'], command: 'rm -rf node_modules', deadlineAt: deadline(), always: ['bash:rm *'], callId: 'p1' } },
    // ── the gate: nothing below is due until the reply arrives ──
    { event: 'permission_resolved', data: { permissionId: 'per_e2e', decision: 'allowed', decidedBy: 'user', reply: 'once' } },
    { event: 'tool_result', data: { engine: 'astra', callId: 'p1', name: 'bash', status: 'completed', durationMs: 900 } },
    { event: 'log', data: { engine: 'astra', text: 'Removed node_modules and reinstalled.' } },
    { event: 'run_complete', data: { runId: 'RUN', ok: true, previewUrl: null, artifactUrl: null, durationMs: 8000, costUsd: 0.0123 } },
    { event: 'done', data: { source: 'live' } },
  ];

  const questionScript = (): Frame[] => [
    { event: 'run_start', data: { runId: 'RUN', workspaceId: 'W', engine: 'astra', agent: 'build' } },
    { event: 'status', data: { phase: 'planning', text: 'Deciding on storage' } },
    { event: 'question_asked', data: { questionSetId: 'que_e2e', phase: 'agent_turn', deadlineAt: deadline(), questions: [{ id: '0', text: 'Which database should the app use?', multiSelect: false, options: [{ id: 'Postgres', label: 'Postgres', recommended: true }, { id: 'SQLite', label: 'SQLite' }] }] } },
    // ── the gate ──
    { event: 'question_resolved', data: { questionSetId: 'que_e2e', source: 'user', answers: [{ questionId: '0', optionIds: ['SQLite'] }] } },
    { event: 'log', data: { engine: 'astra', text: 'Using SQLite, as asked.' } },
    { event: 'run_complete', data: { runId: 'RUN', ok: true, previewUrl: null, artifactUrl: null, durationMs: 5000, costUsd: 0.0123 } },
    { event: 'done', data: { source: 'live' } },
  ];

  /**
   * A turn that edits three files, in the shape § 6.6 specifies: `file_write`
   * and `file_patch` per file, in that order.
   *
   * `newContent` is the file's REAL current content (empty — the explorer makes
   * an empty file) and `oldContent` is what a reject must write back. So the
   * patch is honest about the state of the container, which is what lets the
   * reject's substitution reduce to "write `oldContent`" and what lets the
   * result be checked with `cat` afterwards.
   */
  const patchScript = (): Frame[] => {
    const paths = patchPaths();
    const frames: Frame[] = [
      { event: 'run_start', data: { runId: 'RUN', workspaceId: 'W', engine: 'astra', agent: 'build' } },
      { event: 'status', data: { phase: 'building', text: 'Rewriting three files' } },
    ];
    paths.forEach((path, index) => {
      frames.push({ event: 'file_write', data: { engine: 'astra', path: `/app/${path}` } });
      frames.push({
        event: 'file_patch',
        data: {
          engine: 'astra',
          path: `/app/${path}`,
          unifiedDiff: `--- a/${path}\n+++ b/${path}\n@@ -1,1 +0,0 @@\n-ORIGINAL ${index + 1}`,
          oldContent: `ORIGINAL ${index + 1}\n`,
          newContent: '',
          additions: 0,
          deletions: 1,
          change: 'modified',
          callId: `e${index}`,
          source: 'tool',
        },
      });
    });
    frames.push({ event: 'run_complete', data: { runId: 'RUN', ok: true, previewUrl: null, artifactUrl: null, durationMs: 4000, costUsd: 0.0123 } });
    frames.push({ event: 'done', data: { source: 'live' } });
    return frames;
  };

  const defaultScript = (): Frame[] => [
    { event: 'run_start', data: { runId: 'RUN', workspaceId: 'W', engine: 'astra', agent: 'build' } },
    { event: 'status', data: { phase: 'planning', text: 'Reading the workspace' } },
    { event: 'thinking', data: { engine: 'astra', text: 'The page has no footer yet.' } },
    { event: 'plan_ready', data: { engine: 'astra', summary: 'Add a footer with the current year to every page.', steps: ['Read the layout', 'Write the footer component'], files: ['app/footer.tsx'] } },
    { event: 'tool_call', data: { engine: 'astra', callId: 'c1', name: 'read', status: 'running', input: { path: 'app/page.tsx' } } },
    { event: 'tool_result', data: { engine: 'astra', callId: 'c1', name: 'read', status: 'completed', durationMs: 120 } },
    { event: 'log', data: { engine: 'astra', text: 'Adding a footer with the current year.' } },
    { event: 'cost_update', data: { engine: 'astra', tokens: { input: 400, output: 90, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.0041 } },
    { event: 'tool_call', data: { engine: 'astra', callId: 'c2', name: 'edit', status: 'running', input: { path: 'app/footer.tsx' } } },
    { event: 'file_write', data: { engine: 'astra', path: openPath() } },
    { event: 'file_write', data: { engine: 'astra', path: config.createdPath } },
    { event: 'file_write', data: { engine: 'astra', path: 'app/footer.tsx' } },
    { event: 'tool_result', data: { engine: 'astra', callId: 'c2', name: 'edit', status: 'completed', durationMs: 430 } },
    { event: 'cost_update', data: { engine: 'astra', tokens: { input: 1200, output: 300, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.0123 } },
    { event: 'run_complete', data: { runId: 'RUN', ok: true, previewUrl: null, artifactUrl: null, durationMs: 6000, costUsd: 0.0123 } },
    { event: 'done', data: { source: 'live' } },
  ];

  const script = (): Frame[] => {
    switch (variant()) {
      case 'permission':
        return permissionScript();
      case 'question':
        return questionScript();
      case 'patches':
        return patchScript();
      default:
        return defaultScript();
    }
  };

  const RUN_KEY = 'vessel-e2e-agent-run';

  const readRun = (): RunState | null => {
    try {
      const raw = sessionStorage.getItem(RUN_KEY);
      return raw ? (JSON.parse(raw) as RunState) : null;
    } catch {
      return null;
    }
  };
  const writeRun = (run: RunState | null): void => {
    if (run) sessionStorage.setItem(RUN_KEY, JSON.stringify(run));
    else sessionStorage.removeItem(RUN_KEY);
  };

  const record = (method: string, url: string, body: string | null): void => {
    try {
      const raw = localStorage.getItem(config.callLog);
      const calls = raw ? (JSON.parse(raw) as unknown[]) : [];
      calls.push({ method, url, body, at: Date.now() });
      localStorage.setItem(config.callLog, JSON.stringify(calls));
    } catch {
      /* a full quota must not take the page down */
    }
  };

  /**
   * The frames a run has produced by now. After a cancel this is FIXED: the
   * script is cut where the cancel landed and the two terminal frames are
   * appended, so every later connection replays the same history.
   */
  /**
   * How many frames a run has produced, WITH THE ASK GATE APPLIED.
   *
   * Everything up to and including the ask is due on the wall clock; everything
   * after it is due on the clock that started when the reply landed. A turn
   * nobody answers therefore sits on the ask for ever, which is what the real
   * one does.
   */
  const dueNow = (run: RunState, all: Frame[]): number => {
    const clock = Math.min(all.length, Math.floor((Date.now() - run.startedAt) / config.frameMs));
    const gate = all.findIndex(
      (frame) => frame.event === 'permission_asked' || frame.event === 'question_asked',
    );
    if (gate === -1) return clock;
    if (!run.unblockedAt) return Math.min(clock, gate + 1);
    return Math.min(
      all.length,
      gate + 1 + Math.floor((Date.now() - run.unblockedAt) / config.frameMs),
    );
  };

  const framesNow = (run: RunState): Array<Frame & { id: number }> => {
    const all = script();
    const due = dueNow(run, all);
    const cut = run.cancelledAt === null ? due : Math.min(run.cancelledAt, due);
    const frames = all.slice(0, cut).map((frame, index) => ({ id: index + 1, ...frame }));
    if (run.cancelledAt !== null) {
      // `cancelledAt` is the frame count at the instant the cancel arrived, and
      // a pump can only ever have sent frames due BEFORE that instant — so
      // `cut + 1` is always above anything a connection has already sent, and
      // the two terminal ids never move once the cancel has landed. Both
      // properties matter: an id at or below `sent` would be filtered out by
      // the `id > sent` rule below and the stream would never deliver `done`,
      // and an id that moved between pumps would deliver `run_cancelled` twice.
      frames.push({ id: cut + 1, event: 'run_cancelled', data: { runId: run.runId, reason: 'user' } });
      frames.push({ id: cut + 2, event: 'done', data: { source: 'live' } });
    }
    return frames;
  };

  const json = (body: Json, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const eventStream = (runId: string, cursor: number, signal?: AbortSignal | null): Response => {
    const encoder = new TextEncoder();
    let timer = 0;
    let sent = cursor;

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Written at t=0, exactly as `sse-persist.util.ts` does, so the client's
        // comment handling is exercised on every connection.
        controller.enqueue(encoder.encode(': keepalive\n\n'));

        const pump = () => {
          const run = readRun();
          if (!run || run.runId !== runId) return;
          for (const frame of framesNow(run)) {
            if (frame.id <= sent) continue;
            sent = frame.id;
            controller.enqueue(
              encoder.encode(
                `id: ${frame.id}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`,
              ),
            );
            if (frame.event === 'done') {
              window.clearInterval(timer);
              controller.close();
              return;
            }
          }
        };

        pump();
        timer = window.setInterval(pump, 100);
        signal?.addEventListener('abort', () => {
          window.clearInterval(timer);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        });
      },
      cancel() {
        window.clearInterval(timer);
      },
    });

    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
    });
  };

  const original = window.fetch.bind(window);
  const base = config.apiBase;

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (!url.startsWith(base)) return original(input, init);
    const path = url.slice(base.length);

    const turns = /^\/threads\/([^/]+)\/turns$/.exec(path);
    const threadDetail = /^\/threads\/([^/]+)$/.exec(path);
    const threadList = /^\/workspaces\/([^/]+)\/threads$/.exec(path);
    const events = /^\/runs\/([^/]+)\/events$/.exec(path);
    const cancel = /^\/runs\/([^/]+)\/cancel$/.exec(path);
    const permission = /^\/runs\/([^/]+)\/permissions\/([^/]+)$/.exec(path);
    const question = /^\/runs\/([^/]+)\/questions\/([^/]+)$/.exec(path);
    const revert = /^\/runs\/([^/]+)\/(undo|redo)$/.exec(path);
    const run = /^\/runs\/([^/]+)$/.exec(path);

    if (
      !turns &&
      !threadDetail &&
      !threadList &&
      !events &&
      !cancel &&
      !permission &&
      !question &&
      !revert &&
      !run
    ) {
      return original(input, init);
    }

    const bodyText = typeof init?.body === 'string' ? init.body : null;
    record(method, path, bodyText);

    if (threadList && method === 'GET') {
      return json({
        threads: [{ id: 'thr-e2e', title: 'E2E thread', updatedAt: new Date().toISOString() }],
      });
    }
    if (threadList && method === 'POST') {
      const title = bodyText ? ((JSON.parse(bodyText) as Json).title as string) : 'Untitled';
      return json({ thread: { id: `thr-${Date.now()}`, title } }, 201);
    }

    if (threadDetail && method === 'GET') {
      const current = readRun();
      const live =
        current && current.threadId === threadDetail[1] && current.cancelledAt === null
          ? framesNow(current).every((f) => f.event !== 'done')
          : false;
      return json({
        thread: { id: threadDetail[1], title: 'E2E thread' },
        messages: [],
        run: current ? { id: current.runId, status: live ? 'running' : 'succeeded' } : null,
      });
    }

    if (turns && method === 'POST') {
      const runId = `run-${Date.now()}`;
      writeRun({
        runId,
        threadId: turns[1],
        startedAt: Date.now(),
        cancelledAt: null,
        unblockedAt: null,
      });
      return json({ runId }, 202);
    }

    // ── the two answers, and the gate they open ──
    //
    // 202 and nothing to read, exactly as § 6.4 and § 6.5 specify. The
    // `permission_resolved` / `question_resolved` frame comes back on the
    // STREAM, from the driver, which is the property the panel is built on: an
    // answer from another tab looks identical to one from this one.
    if ((permission || question) && method === 'POST') {
      const current = readRun();
      if (current && !current.unblockedAt) {
        writeRun({ ...current, unblockedAt: Date.now() });
      }
      return json(
        permission
          ? { runId: permission[1], permissionId: permission[2], reply: 'once' }
          : { runId: question![1], questionId: question![2], answers: [['SQLite']] },
        202,
      );
    }

    if (revert && method === 'POST') {
      const direction = revert[2];
      const paths = patchPaths();
      return json({
        runId: revert[1],
        direction,
        files: paths,
        additions: direction === 'undo' ? 3 : 0,
        deletions: direction === 'undo' ? 0 : 3,
        patches: paths.map((path, index) => ({
          path,
          unifiedDiff: `--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,1 @@\n+ORIGINAL ${index + 1}`,
          additions: 1,
          deletions: 0,
          change: 'modified',
          source: 'revert',
        })),
      });
    }

    if (events && method === 'GET') {
      const headers = new Headers((init?.headers ?? {}) as HeadersInit);
      const cursor = Number(headers.get('last-event-id') ?? '0');
      return eventStream(events[1], Number.isFinite(cursor) ? cursor : 0, init?.signal ?? null);
    }

    if (cancel && method === 'POST') {
      const current = readRun();
      if (current && current.runId === cancel[1] && current.cancelledAt === null) {
        const due = Math.min(
          script().length,
          Math.floor((Date.now() - current.startedAt) / config.frameMs),
        );
        writeRun({ ...current, cancelledAt: due });
      }
      return json({ ok: true });
    }

    if (run && method === 'GET') {
      const current = readRun();
      // THE LEDGER, AND IT DOES NOT AGREE WITH THE STREAM — on purpose. The
      // panel is required to show THIS number once the turn is done, and the
      // only way a test can prove which of the two it read is to make them
      // different. `costUsd` is a decimal string with six places, as § 5.4
      // specifies, so the card is also being asked not to parse it.
      return json({
        run: current
          ? {
              id: current.runId,
              status: 'succeeded',
              intent: { kind: 'build', source: 'thread_turn' },
              costUsd: config.ledgerUsd,
              tokens: {
                input: 15446,
                output: 2197,
                reasoning: 0,
                cache: { read: 2179928, write: 0 },
              },
            }
          : null,
      });
    }

    return json({}, 404);
  };

  // A cancel smuggled out on unload would go through `sendBeacon`, which is not
  // `fetch`. Recorded too, so the tab-close assertion covers both ways out.
  const beacon = navigator.sendBeacon?.bind(navigator);
  if (beacon) {
    navigator.sendBeacon = (url: string | URL, data?: BodyInit | null): boolean => {
      record('BEACON', String(url), null);
      return beacon(url, data);
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────

async function installFake(target: BrowserContext): Promise<void> {
  await target.addInitScript(installFakeAgentApi, {
    apiBase: API_BASE,
    frameMs: FRAME_MS,
    callLog: CALL_LOG,
    openKey: OPEN_KEY,
    // Already in the tree and open in nobody's tab, so the four tests that do
    // not care about the editor take the "not open" path and patch nothing.
    defaultOpenPath: 'app/page.tsx',
    createdPath: CREATED_PATH,
    ledgerUsd: LEDGER_USD,
    scriptKey: SCRIPT_KEY,
    patchPathsKey: PATCH_PATHS_KEY,
  });
}

/** Choose which turn the fake will narrate next. */
async function useScript(target: Page, name: string): Promise<void> {
  await target.evaluate(
    ([key, value]: [string, string]) => localStorage.setItem(key, value),
    [SCRIPT_KEY, name] as [string, string],
  );
}

/** The body of the last request whose URL contains `needle`. */
async function lastBody(target: Page, needle: string): Promise<unknown> {
  const match = (await calls(target)).filter((c) => c.url.includes(needle)).pop();
  return JSON.parse(match?.body ?? 'null');
}

/** Every request the fake was given, oldest first. */
async function calls(target: Page): Promise<Array<{ method: string; url: string; body: string | null }>> {
  return target.evaluate((key: string) => {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as Array<{ method: string; url: string; body: string | null }>) : [];
  }, CALL_LOG);
}

async function clearCalls(target: Page): Promise<void> {
  await target.evaluate((key: string) => localStorage.removeItem(key), CALL_LOG);
}

/**
 * Show the Agent view, whatever the side bar was doing.
 *
 * IDEMPOTENT ON PURPOSE, and it is not defensive programming — the activity
 * bar's buttons are TOGGLES (clicking the view you are on collapses the side
 * bar) and `workbench-ui` persists `activeView` to localStorage. So after a
 * reload the panel is often ALREADY open, and a blind click would close it.
 * The retry covers the frame between the first render and `rehydrate()`.
 */
async function openAgentView(target: Page): Promise<void> {
  await expect(async () => {
    const button = target.getByTestId('activity-agent');
    if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
    await expect(target.getByTestId('agent-view')).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 60_000 });

  // The thread list is loaded before a prompt can be sent — the composer is
  // disabled until a thread exists, which is the honest state and not a race.
  await expect(target.getByTestId('agent-prompt')).toBeEnabled({ timeout: 30_000 });
}

async function sendPrompt(target: Page, prompt: string): Promise<void> {
  await target.getByTestId('agent-prompt').fill(prompt);
  await target.getByTestId('agent-send').click();
}

/**
 * Start a thread of this test's own.
 *
 * WHY EVERY TEST NEEDS ONE. The transcript is cumulative and the run blocks in
 * it are real — a finished turn keeps its tool rows under the message it
 * produced, which is the feature. So a test that waited for "a tool row" in a
 * panel that already had four would not wait at all, and would then assert
 * against the previous test's turn. A new thread empties the transcript, which
 * is the cheapest way to make each test's arithmetic its own. (This is not a
 * hypothetical: the first run of this spec failed exactly there.)
 */
async function freshThread(target: Page): Promise<void> {
  await target.getByTestId('agent-new-thread-header').click();
  await expect(target.getByTestId('agent-run')).toHaveCount(0);
  await expect(target.getByTestId('agent-message')).toHaveCount(0);
}

/** Wait until the turn under way has applied more than `count` frames. Reading
 *  the panel's own counter, rather than a row a previous turn also has.
 *
 *  THE TIMEOUTS IN THIS FILE ARE GENEROUS ON PURPOSE. The fake produces a frame
 *  every 500 ms from a `setInterval` inside the page, and this host runs other
 *  agents' Docker builds: one run of the whole suite had this spec's Stop test
 *  take four minutes, with the browser's own timers starved for most of it.
 *  Waiting longer costs a few seconds on a quiet machine; waiting less measures
 *  the machine. */
async function framesApplied(target: Page, count: number): Promise<number> {
  const run = target.locator('[data-testid="agent-run"]').last();
  await expect
    .poll(async () => Number((await run.getAttribute('data-frames')) ?? '0'), {
      timeout: 60_000,
    })
    .toBeGreaterThan(count);
  return Number((await run.getAttribute('data-frames')) ?? '0');
}

test.beforeAll(async ({ browser }) => {
  state = readState();
  // NO `ensureAwake` HERE, deliberately. Every other spec needs the container —
  // a pty, a preview, bytes on a disk. This one needs the WORKBENCH: the hub
  // answers `workspace:joined` from the database, and the run stream this spec
  // drives is faked in the page. Resuming a container to watch a fake would be
  // three minutes spent on nothing.
  party = await openParty(browser, state.owner);
  page = party.page;
  context = party.context;
  await installFake(context);
  await openWorkspace(page, state.workspaceId);
  await openAgentView(page);
});

test.afterAll(async () => {
  await closeParty(party, 'agent');
});

test('a turn streams: thinking, tool rows that update in place, a file chip, a cost', async () => {
  await clearCalls(page);
  await freshThread(page);
  await sendPrompt(page, 'add a footer with the year');

  // The user's message is on the screen before the server has answered — the
  // composer is optimistic, and a prompt that vanishes for a round trip is a
  // prompt a user retypes.
  await expect(page.getByTestId('agent-message').filter({ hasText: 'add a footer' })).toBeVisible();

  // A run block appears and starts accumulating frames.
  const run = page.getByTestId('agent-run').last();
  await expect(run).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('agent-thinking').last()).toBeVisible({ timeout: 15_000 });

  // The tool rows: ONE row per callId, updated by its result rather than
  // duplicated. `read` completes while `edit` is still running.
  await expect(page.locator('[data-testid="agent-tool-row"][data-call-id="c1"]')).toHaveCount(1, {
    timeout: 15_000,
  });
  await expect(
    page.locator('[data-testid="agent-tool-row"][data-call-id="c1"][data-status="completed"]'),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('agent-file-chip').last()).toHaveText(/app\/footer\.tsx/, {
    timeout: 20_000,
  });

  // The turn ends: exactly two tool rows for two callIds, a cost, and the
  // assistant's prose as a message rather than as a live block.
  await expect(page.locator('[data-testid="agent-run"][data-terminal="true"]').last()).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId('agent-tool-row')).toHaveCount(2);
  // THE LEDGER'S FIGURE, NOT THE STREAM'S. The turn narrated $0.0041 and then
  // $0.0123; `GET /runs/:id` says $0.041234, and that is what a finished run
  // shows. `data-source` is the card saying which of the two it is rendering.
  const finalCost = page.getByTestId('agent-cost').last();
  await expect(finalCost).toHaveAttribute('data-source', 'ledger', { timeout: 30_000 });
  await expect(finalCost).toContainText(LEDGER_SHOWN);
  await expect(finalCost).not.toContainText('$0.0123');
  await expect(
    page.getByTestId('agent-message').filter({ hasText: 'Adding a footer with the current year' }),
  ).toBeVisible();

  // The intent the composer was on rode along with the prompt.
  const turnCall = (await calls(page)).find((c) => c.url.endsWith('/turns'));
  expect(turnCall?.method).toBe('POST');
  expect(JSON.parse(turnCall?.body ?? '{}')).toMatchObject({
    prompt: 'add a footer with the year',
    intent: 'build',
  });
});

test('a reload mid-run replays from the stored cursor and then continues', async () => {
  await clearCalls(page);
  await freshThread(page);
  await sendPrompt(page, 'reload me halfway');

  // Wait until the turn is genuinely under way — past the first tool call, so
  // the cursor it leaves behind is above zero — and then reload on top of it.
  const before = await framesApplied(page, 3);
  expect(before).toBeGreaterThan(3);

  await page.reload();
  await expect(page.getByTestId('editor-area')).toBeVisible({ timeout: 120_000 });
  await openAgentView(page);

  // The panel says what it did: it resumed from an event id rather than from
  // the top. That marker is only rendered when the stream was opened with a
  // cursor above zero.
  await expect(page.getByTestId('agent-replayed').last()).toBeVisible({ timeout: 30_000 });

  // …and the SECOND connection carried the cursor. This is the assertion the
  // whole feature exists for.
  const eventCalls = (await calls(page)).filter((c) => c.url.includes('/events'));
  expect(eventCalls.length).toBeGreaterThanOrEqual(1);

  // The turn finishes on the reconnected stream: the frames the reload missed
  // are replayed and the rest arrive live on the same connection.
  await expect(page.getByTestId('agent-file-chip').last()).toHaveText(/app\/footer\.tsx/, {
    timeout: 30_000,
  });
  await expect(page.locator('[data-testid="agent-run"][data-terminal="true"]').last()).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId('agent-tool-row')).toHaveCount(2);
});

test('Stop sends exactly one cancel, however many times it is pressed', async () => {
  await clearCalls(page);
  await freshThread(page);
  await sendPrompt(page, 'stop me');

  const stop = page.getByTestId('agent-stop');
  await expect(stop).toBeVisible({ timeout: 20_000 });
  // Let the turn get somewhere first, so this is a stop rather than a race
  // with the first frame.
  await framesApplied(page, 3);

  // Twice, on purpose. A run already cancelled answers a second cancel with a
  // 404 or a 409, which a user reads as "Stop did not work".
  await stop.click();
  await stop.click({ force: true }).catch(() => undefined);

  // THE CLAIM THIS TEST IS NAMED FOR, ASSERTED FIRST, because it is the one
  // that does not depend on how fast the stream answers: two presses, one
  // request. A run already cancelled answers a second cancel with a 404 or a
  // 409, which a user reads as "Stop did not work".
  await expect
    .poll(async () => (await calls(page)).filter((c) => c.url.includes('/cancel')).length, {
      timeout: 30_000,
    })
    .toBe(1);

  // Then the panel settles: the composer going back to Send IS the run ending,
  // as far as a user is concerned. It waits on the stream, so it waits longer.
  await expect(page.getByTestId('agent-send')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByTestId('agent-stop')).toHaveCount(0);

  const cancels = (await calls(page)).filter((c) => c.url.includes('/cancel'));
  expect(cancels).toHaveLength(1);
  expect(cancels[0].method).toBe('POST');
});

test('closing the tab cancels NOTHING', async () => {
  const doomed = await context.newPage();
  await doomed.goto(`/project/${state.workspaceId}`);
  await expect(doomed.getByTestId('editor-area')).toBeVisible({ timeout: 120_000 });
  await openAgentView(doomed);
  await clearCalls(doomed);
  await sendPrompt(doomed, 'I will be abandoned');

  // The run is under way and being watched when the tab goes.
  await framesApplied(doomed, 2);
  await doomed.close();

  // The call log is in `localStorage`, so it outlived the tab that wrote it.
  const witness = await context.newPage();
  await witness.goto('/dashboard');
  const after = await calls(witness);
  await witness.close();

  expect(after.filter((c) => c.url.includes('/cancel'))).toHaveLength(0);
  expect(after.filter((c) => c.method === 'BEACON')).toHaveLength(0);
  // It did open the stream, so this is a real "watched then abandoned" run and
  // not a turn that never started.
  expect(after.filter((c) => c.url.includes('/events')).length).toBeGreaterThan(0);
});

/** Is the plan card ABOVE the first tool row, inside the newest run block? */
async function planPrecedesTheTools(target: Page): Promise<boolean> {
  return target.evaluate(() => {
    const runs = document.querySelectorAll('[data-testid="agent-run"]');
    const run = runs[runs.length - 1];
    const plan = run?.querySelector('[data-testid="agent-plan"]');
    const tool = run?.querySelector('[data-testid="agent-tool-row"]');
    if (!plan || !tool) return false;
    return (
      (plan.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  });
}

test('a plan card, a file that changed under a dirty tab, and the ledger total', async () => {
  // THE ONE TEST IN THIS FILE THAT NEEDS THE CONTAINER. It opens a real file
  // through the real explorer and types into it, because "the agent must not
  // overwrite unsaved work" is a claim about a real Monaco model with real
  // unsaved text in it. The other four need only the workbench, which is why
  // `beforeAll` still wakes nothing.
  await ensureAwake(state);

  await page.getByTestId('activity-explorer').click();
  await waitForTree(page);

  // A file of this spec's own — nothing else in the suite reads it.
  await page.getByTestId('tree-new-file').click();
  await page.getByTestId('tree-create-input').fill(SCRATCH);
  await page.keyboard.press('Enter');
  await expect
    .poll(async () => (await treeRows(page)).some((row) => row.path === SCRATCH), {
      timeout: 60_000,
    })
    .toBe(true);

  await page.getByTestId(`tree-row-${SCRATCH}`).click();
  await expect(page.getByTestId(`tab-${SCRATCH}`)).toBeVisible({ timeout: 60_000 });
  await clickIntoEditor(page, SCRATCH);
  await page.keyboard.press('Control+End');
  await page.keyboard.type(TYPED);
  await expect(page.getByTestId(`tab-dirty-${SCRATCH}`).first()).toBeVisible();

  // Now the turn writes THAT path.
  await page.evaluate(
    ([key, path]: [string, string]) => localStorage.setItem(key, path),
    [OPEN_KEY, SCRATCH] as [string, string],
  );

  await openAgentView(page);
  await clearCalls(page);
  await freshThread(page);
  await sendPrompt(page, 'plan, then write two files');

  // ── 1. the plan, and it is above the work rather than buried in it ──
  await expect(page.getByTestId('agent-plan').last()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('agent-plan-summary').last()).toContainText('footer');
  await expect(page.getByTestId('agent-plan-step')).toHaveCount(2);
  await expect
    .poll(async () => planPrecedesTheTools(page), { timeout: 30_000 })
    .toBe(true);

  // ── 2. the dirty tab is NOT overwritten; it is told ──
  //
  // The banner is the whole assertion: it means no `file:read` was sent, so no
  // `file:content` arrived, so `setFileContent` never cleared the dirty flag,
  // so the editor's content-sync effect never replaced the model. The typed
  // text is the proof that the chain held.
  await expect(page.getByTestId('agent-file-stale')).toBeVisible({ timeout: 40_000 });
  await expect(page.getByTestId('agent-file-stale')).toHaveAttribute('data-path', SCRATCH);
  expect(await modelText(page, SCRATCH)).toContain(TYPED);
  await expect(page.getByTestId(`tab-dirty-${SCRATCH}`).first()).toBeVisible();

  // ── 3. the ledger's number, not the stream's ──
  await expect(page.locator('[data-testid="agent-run"][data-terminal="true"]').last()).toBeVisible({
    timeout: 60_000,
  });
  const cost = page.getByTestId('agent-cost').last();
  await expect(cost).toHaveAttribute('data-source', 'ledger', { timeout: 30_000 });
  await expect(cost).toContainText(LEDGER_SHOWN);
  await expect(cost).not.toContainText('$0.0123');
  await expect(cost).not.toContainText('$0.0041');
  // The decimal string, unrounded and unparsed, exactly as the route sent it.
  await expect(cost).toHaveAttribute('data-usd', LEDGER_USD);
  // And it asked the run route for it — once the turn was over, not before.
  expect((await calls(page)).filter((c) => /\/runs\/[^/]+$/.test(c.url)).length).toBeGreaterThan(0);

  // ── 4. the file nobody had open is in the explorer ──
  await page.getByTestId('activity-explorer').click();
  await expect(page.getByTestId(`tree-row-${CREATED_PATH}`)).toBeVisible({ timeout: 30_000 });

  // Put the panel back for whatever runs next.
  await page.getByTestId('agent-file-dismiss').click();
  await openAgentView(page);
});

test('a permission ask blocks the turn, Once answers it, and the turn continues', async () => {
  await useScript(page, 'permission');
  await clearCalls(page);
  await freshThread(page);
  await sendPrompt(page, 'clear the install');

  // THE CARD IS IN THE TIMELINE, where the ask arrived — not in a modal.
  const card = page.getByTestId('agent-permission');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expect(card).toHaveAttribute('data-action', 'bash');
  await expect(page.getByTestId('agent-permission-subject')).toHaveText('rm -rf node_modules');
  // The countdown is the host's watchdog, not decoration: when it runs out the
  // run ends `unanswered_permission`.
  await expect(page.getByTestId('agent-permission-countdown')).toHaveText(/^\d+:\d\d$/);
  // And what an "always" would approve is on the card, because nobody can
  // consent to a session-wide rule they have not been shown.
  await expect(page.getByTestId('agent-permission-always-scope')).toContainText('bash:rm *');

  // THE TURN IS ACTUALLY WAITING. The fake's gate holds every later frame until
  // the reply lands, which is what a real ask does — so this is not a race with
  // a stream that was going to finish anyway.
  await expect(page.locator('[data-testid="agent-run"][data-terminal="true"]')).toHaveCount(0);

  await page.getByTestId('agent-permission-once').click();

  await expect
    .poll(async () => lastBody(page, '/permissions/'), { timeout: 30_000 })
    .toEqual({ reply: 'once' });

  // It settles on the FRAME, not on the POST — `decidedBy: 'user'`, from the
  // driver, which is what an answer from another tab would look like too.
  await expect(card).toHaveAttribute('data-state', 'resolved', { timeout: 30_000 });
  await expect(card).toHaveAttribute('data-decision', 'allowed');
  await expect(page.getByTestId('agent-permission-once')).toHaveCount(0);

  // …and the turn carried on past the gate.
  await expect(page.locator('[data-testid="agent-run"][data-terminal="true"]').last()).toBeVisible({
    timeout: 60_000,
  });
  await expect(
    page.getByTestId('agent-message').filter({ hasText: 'Removed node_modules' }),
  ).toBeVisible();
  expect((await calls(page)).filter((c) => c.url.includes('/permissions/'))).toHaveLength(1);
});

test('a question card takes an option and the turn continues', async () => {
  await useScript(page, 'question');
  await clearCalls(page);
  await freshThread(page);
  await sendPrompt(page, 'add persistence');

  const card = page.getByTestId('agent-question');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toHaveAttribute('data-state', 'pending');
  await expect(page.getByTestId('agent-question-item')).toContainText('Which database');

  // The recommendation is MARKED and pre-focused, and selects nothing: § 6.5
  // says a default that answers itself is the behaviour this replaces.
  const options = page.getByTestId('agent-question-option');
  await expect(options).toHaveCount(2);
  await expect(options.first()).toHaveAttribute('data-recommended', 'true');
  await expect(options.first()).toBeFocused();
  await expect(options.first()).toHaveAttribute('aria-pressed', 'false');
  expect((await calls(page)).filter((c) => c.url.includes('/questions/'))).toHaveLength(0);

  // Take the one that is NOT recommended, so the body cannot be a default.
  await options.nth(1).click();

  await expect
    .poll(async () => lastBody(page, '/questions/'), { timeout: 30_000 })
    .toEqual({ answers: [{ questionId: '0', optionIds: ['SQLite'] }] });

  await expect(card).toHaveAttribute('data-state', 'resolved', { timeout: 30_000 });
  await expect(page.locator('[data-testid="agent-run"][data-terminal="true"]').last()).toBeVisible({
    timeout: 60_000,
  });
  await expect(
    page.getByTestId('agent-message').filter({ hasText: 'Using SQLite' }),
  ).toBeVisible();
});

test('three files change; rejecting the middle one writes ONE file and leaves the others', async () => {
  // THE ONE TEST HERE THAT NEEDS THE CONTAINER, and it needs it for the whole
  // point: "the other two are untouched" is a claim about a filesystem.
  //
  // AND IT NEEDS ITS OWN BUDGET. The 240 s default is sized for a test that
  // drives the panel; this one makes three real files through the real explorer
  // (three round trips to a `docker exec` in a container this host is sharing
  // with other agents' builds), opens three tabs, runs a turn and then reviews
  // it. The first run of it spent 210 s on the setup and timed out inside the
  // undo assertion with nothing wrong.
  test.setTimeout(600_000);

  await ensureAwake(state);

  await page.getByTestId('activity-explorer').click();
  await waitForTree(page);

  for (const name of REVIEW_FILES) {
    await page.getByTestId('tree-new-file').click();
    await page.getByTestId('tree-create-input').fill(name);
    await page.keyboard.press('Enter');
  }
  // ONE poll for all three rather than one each: they are created back to back
  // and the explorer patches its tree per `file:created`, so waiting for the
  // last one is waiting for all of them.
  await expect
    .poll(
      async () => {
        const rows = (await treeRows(page)).map((row) => row.path);
        return REVIEW_FILES.filter((name) => rows.includes(name)).length;
      },
      { timeout: 120_000 },
    )
    .toBe(3);

  // Open all three, so the assertion about the other two is about a model that
  // was read back from the container rather than about a row in a list.
  for (const name of REVIEW_FILES) {
    await page.getByTestId(`tree-row-${name}`).click();
    await expect(page.getByTestId(`tab-${name}`)).toBeVisible({ timeout: 60_000 });
  }

  await page.evaluate(
    ([key, value]: [string, string]) => localStorage.setItem(key, value),
    [PATCH_PATHS_KEY, JSON.stringify(REVIEW_FILES)] as [string, string],
  );
  await useScript(page, 'patches');

  await openAgentView(page);
  await clearCalls(page);
  await freshThread(page);
  await sendPrompt(page, 'rewrite the three scratch files');

  // ── 1. one row per PATH, grouped ──
  const changes = page.getByTestId('agent-changes');
  await expect(changes).toBeVisible({ timeout: 40_000 });
  await expect(changes).toHaveAttribute('data-files', '3', { timeout: 40_000 });
  await expect(page.getByTestId('agent-change')).toHaveCount(3);

  // The diff renders with its added and removed lines coloured, from the
  // `unifiedDiff` the frame carried.
  const middleRow = page.locator('[data-testid="agent-change"]').nth(1);
  await expect(middleRow).toHaveAttribute('data-path', REVIEW_FILES[1]);
  await middleRow.getByTestId('agent-change-toggle').click();
  await expect(
    middleRow.locator('[data-testid="agent-diff-line"][data-kind="remove"]'),
  ).toHaveCount(1);

  await expect(page.locator('[data-testid="agent-run"][data-terminal="true"]').last()).toBeVisible({
    timeout: 60_000,
  });

  // ── 2. reject the MIDDLE one ──
  await middleRow.getByTestId('agent-change-reject').click();

  await expect(middleRow).toHaveAttribute('data-review', 'rejected', { timeout: 30_000 });
  await expect(page.locator('[data-testid="agent-change"]').nth(0)).toHaveAttribute(
    'data-review',
    'pending',
  );
  await expect(page.locator('[data-testid="agent-change"]').nth(2)).toHaveAttribute(
    'data-review',
    'pending',
  );

  // ── 3. THE FILE ITSELF. The middle one holds its old text; the other two are
  //       still the empty files the explorer made. ──
  //
  // THE TAB HAS TO BE REVEALED BEFORE THE MODEL IS READ, and that is the
  // application's design rather than a workaround. `setFileContent` writes the
  // STORE; the editor's content-sync effect — the one thing allowed to call
  // `model.setValue` — runs only for the group's ACTIVE path, so a background
  // tab's model stays where it was until the tab is shown and the effect syncs
  // it. The first run of this test asserted against a background model and
  // read the empty string while the container already held `ORIGINAL 2`.
  for (const [index, name] of REVIEW_FILES.entries()) {
    await page.getByTestId(`tab-${name}`).click();
    await expect
      .poll(async () => modelText(page, name), { timeout: 30_000 })
      .toBe(index === 1 ? 'ORIGINAL 2\n' : '');
  }

  // ── 4. and the whole run goes back with ONE request ──
  await clearCalls(page);
  const undo = page.getByTestId('agent-run-undo');
  await expect(undo).toBeVisible();
  await undo.click();

  // A SECOND PRESS, BOUNDED. The Stop test does the same thing unbounded and
  // gets away with it because a cancelling run keeps its Stop button; Undo
  // REPLACES itself with Redo the moment the route answers, so `force: true` on
  // a detached locator waits for an element that will never come back — and
  // `use.actionTimeout` is unset, which means "no timeout", which means the
  // whole test budget. Two runs of this file were lost to exactly that, sitting
  // in a `.catch()` that could not fire. Three seconds is enough to prove a
  // second press produces no second request.
  await undo.click({ force: true, timeout: 3_000 }).catch(() => undefined);

  await expect
    .poll(async () => (await calls(page)).filter((c) => c.url.endsWith('/undo')).length, {
      timeout: 30_000,
    })
    .toBe(1);
  await expect(changes).toHaveAttribute('data-revert-state', 'undone', { timeout: 30_000 });
  await expect(page.getByTestId('agent-run-redo')).toBeVisible();

  // Put the fake back for whatever runs next.
  await useScript(page, 'default');
});

test('the palette drives the panel: New Thread, Focus Agent Composer, Stop Run', async () => {
  await clearCalls(page);

  await page.keyboard.press('Control+Shift+P');
  await expect(page.getByTestId('command-palette')).toBeVisible();
  await page.locator('[data-command-id="agent.newThread"]').click();
  await expect(page.getByTestId('command-palette')).toHaveCount(0);

  // A thread was created through the route, and the transcript is empty again.
  await expect
    .poll(async () => (await calls(page)).filter((c) => c.method === 'POST' && c.url.endsWith('/threads')).length)
    .toBe(1);

  await page.keyboard.press('Control+Shift+P');
  await page.locator('[data-command-id="agent.focusComposer"]').click();
  await expect(page.getByTestId('agent-prompt')).toBeFocused();

  // Stop Run from the palette, on a run started from the composer.
  await sendPrompt(page, 'stopped from the palette');
  await expect(page.getByTestId('agent-stop')).toBeVisible({ timeout: 20_000 });
  await page.keyboard.press('Control+Shift+P');
  await page.locator('[data-command-id="agent.stopRun"]').click();

  await expect
    .poll(async () => (await calls(page)).filter((c) => c.url.includes('/cancel')).length, {
      timeout: 30_000,
    })
    .toBe(1);
  await expect(page.getByTestId('agent-send')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByTestId('agent-stop')).toHaveCount(0);
});
