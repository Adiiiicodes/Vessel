/**
 * The things every spec in this directory needs, written down once.
 *
 * NOTHING HERE STUBS ANYTHING. There is no `page.route` in this file and there
 * is none in any spec that imports it. Every browser these helpers open talks
 * to the real edge, the real TypeScript API, the real Go auth service, the real
 * Go hub and a real workspace container; every helper that reads a fact reads
 * it from one of those. That is the whole difference between this suite and the
 * nine browser checks T084–T092 shipped, each of which put a fake hub in the
 * page and was therefore evidence about the frontend alone.
 *
 * THE THREE THINGS THAT MAKE DRIVING THIS APPLICATION DIFFERENT, each paid for
 * by a run that failed for the wrong reason:
 *
 *   1. HYDRATION. `fill()` on a server-rendered field React has not yet claimed
 *      writes the DOM value only, and the resulting client/server mismatch
 *      makes React abandon the subtree — "This won't be patched up" — so the
 *      form's submit handler is never attached. The page then looks perfect,
 *      accepts typing and answers Sign In with nothing at all: no request, no
 *      error, no spinner. T093a spent four runs proving the application was
 *      fine. T081's "fill until the value sticks" loop does NOT catch it,
 *      because the DOM value survives on its own. `waitForHydration` waits for
 *      React's own `__reactFiber$…` property instead, which is the only signal
 *      that means what it says.
 *
 *   2. THE DEV OVERLAY. `next dev` renders a `<nextjs-portal>` custom element
 *      that takes pointer events over the login form's submit button and over
 *      the bottom of the activity bar. It is an artefact of running the app
 *      from a dev server, so it is hidden — rather than clicked through with
 *      `force: true`, which would also hide a real overlay if one ever
 *      appeared over a control.
 *
 *   3. BACKGROUND THROTTLING. Chromium pauses `requestAnimationFrame` in a
 *      window that is not visible, and a spec with two contexts always has one
 *      backgrounded. Two of T082's latency runs timed out at 30 s over a
 *      working relay. The three flags are in `playwright.config.ts`.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

import {
  expect,
  type Browser,
  type BrowserContext,
  type Frame,
  type Page,
} from '@playwright/test';

import {
  API_BASE,
  STATE_PATH,
  WORKSPACE_ROOT,
  WORKSPACE_USER,
  type E2eState,
  type E2eUser,
} from './state';

const exec = promisify(execFile);

/**
 * Wide enough for the workbench, which sets `min-w-[821px]` and will not lay
 * out under it, and tall enough that the panel is not a two-row terminal.
 */
export const VIEWPORT = { width: 1600, height: 1000 };

/** The fixture `globalSetup` built. Read inside `beforeAll`, never at module scope:
 *  Playwright loads every spec file to COLLECT its tests before `globalSetup`
 *  runs, so a top-level read turns the first run of a clean checkout into a
 *  collection error instead of a test run. */
export function readState(): E2eState {
  return JSON.parse(readFileSync(STATE_PATH, 'utf8')) as E2eState;
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

/**
 * The edge serves a certificate from Caddy's own local CA. Playwright's browser
 * is told to ignore it in `playwright.config.ts`; this is Node, and Node's
 * `fetch` has no per-request escape hatch for a self-signed chain.
 */
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

export async function apiCall<T>(
  method: string,
  route: string,
  opts: { body?: unknown; token?: string; timeoutMs?: number } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${API_BASE}${route}`, {
    method,
    headers: {
      // ONLY when there is one. Fastify's JSON parser answers
      // `400 FST_ERR_CTP_EMPTY_JSON_BODY` to a request that declares this type
      // and then sends nothing, and the dev lifecycle routes — stop, resume,
      // delete — all take no body at all.
      ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 400) };
  }
  return { status: res.status, body: body as T };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fresh access token for a user whose stored one may have aged out. An
 *  access token lives an hour and a full suite run is fifteen minutes, so this
 *  is belt and braces — but a suite that fails at minute 61 with `401` would
 *  look like an authorization defect, which is the worst kind of false alarm. */
export async function freshToken(user: E2eUser): Promise<string> {
  const { status, body } = await apiCall<{ tokens: { accessToken: string } }>(
    'POST',
    '/auth/login',
    { body: { email: user.email, password: user.password } },
  );
  if (status !== 200) throw new Error(`login ${user.email} → HTTP ${status}`);
  return body.tokens.accessToken;
}

/**
 * Make sure the container is AWAKE before a spec opens it.
 *
 * The API's reaper stops a workspace nobody has heartbeated for a while, and a
 * suite that runs for a quarter of an hour with gaps between specs is exactly
 * the shape that gets reaped. Joining a stopped workspace makes the hub resume
 * it (T073) while answering `file:tree` and `terminal:create` with
 * `workspace_not_running` in the meantime — correct behaviour, and a race no
 * assertion has any business running inside.
 */
export async function ensureAwake(state: E2eState): Promise<void> {
  let token = state.owner.accessToken;
  const started = Date.now();

  for (;;) {
    const { status, body } = await apiCall<{ ready: boolean; reason?: string }>(
      'GET',
      `/sandbox/${state.workspaceId}/readiness`,
      { token },
    );
    if (status === 200 && body.ready) return;
    if (status === 401) {
      token = await freshToken(state.owner);
      continue;
    }
    if (Date.now() - started > 300_000) {
      throw new Error(
        `workspace ${state.workspaceId} never became ready (HTTP ${status}, reason ${
          body?.reason ?? '—'
        })`,
      );
    }
    // `stopped` is the only reason worth acting on: `bridge_ip_unresolved` and
    // `agent_not_serving` mean it is already on its way up, and resuming over a
    // resume takes a Redis lock and answers RESUME_IN_PROGRESS.
    if (status === 200 && body.reason === 'stopped') {
      await apiCall('POST', `/dev/workspaces/${state.workspaceId}/resume`, {
        timeoutMs: 600_000,
      });
    }
    await sleep(3_000);
  }
}

// ── the container, from the machine the tests run on ─────────────────────────

/**
 * The workspace's container id, found by the label the launcher puts on it
 * (`apps/api/src/services/sandbox/container-launcher.ts`).
 *
 * WHY THE SUITE IS ALLOWED TO DO THIS. Everything else in this directory is a
 * user's view of the product. This is not: it is the only way to answer "did
 * the bytes actually reach the disk", which is the one question a Save cannot
 * answer from inside the browser — `file:written` carries a size and a
 * revision, and asserting on the app's own acknowledgement of its own write is
 * not evidence that anything was written. The suite runs on the host that owns
 * the Docker socket, so this is a local process call, not a network hop, and it
 * is scoped to a container this run provisioned.
 *
 * `execFile`, never a shell: the path and the id go across as argv, so there is
 * nothing for a filename to escape into.
 */
export async function workspaceContainerId(workspaceId: string): Promise<string> {
  const { stdout } = await exec('docker', [
    'ps',
    '--quiet',
    '--filter',
    `label=vessel.project_id=${workspaceId}`,
  ]);
  const id = stdout.trim().split('\n')[0] ?? '';
  if (!id) {
    throw new Error(`no RUNNING container is labelled vessel.project_id=${workspaceId}`);
  }
  return id;
}

/** Run something in the workspace as its own user. Argv, never a shell string:
 *  the arguments cross as an array, so there is nothing for a path to escape
 *  into. This is how a change is made INSIDE the container without going
 *  through the application — which is the only way to prove that the preview
 *  pane is watching the container rather than watching the editor. */
export async function execInWorkspace(
  workspaceId: string,
  argv: string[],
): Promise<string> {
  const containerId = await workspaceContainerId(workspaceId);
  const { stdout } = await exec(
    'docker',
    ['exec', '-u', WORKSPACE_USER, containerId, ...argv],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  return stdout;
}

/** The bytes on the workspace's disk, as the workspace's own user sees them. */
export async function catInWorkspace(workspaceId: string, path: string): Promise<string> {
  const containerId = await workspaceContainerId(workspaceId);
  const { stdout } = await exec(
    'docker',
    ['exec', '-u', WORKSPACE_USER, containerId, 'cat', `${WORKSPACE_ROOT}/${path}`],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  return stdout;
}

// ── browsers ─────────────────────────────────────────────────────────────────

/** A browser profile pointed at this deployment: its own cookie jar, its own
 *  localStorage, its own socket, and no dev overlay over the controls. */
export async function newContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: VIEWPORT,
    ignoreHTTPSErrors: true,
    // Headless Chromium reports `prefers-color-scheme: light`, and
    // `lib/init-editor-theme.ts` would then pick Monaco's light theme inside a
    // dark shell — a mismatch that is a property of the harness, not the app.
    colorScheme: 'dark',
  });
  await context.addInitScript(() => {
    const inject = () => {
      if (!document.head) {
        requestAnimationFrame(inject);
        return;
      }
      const style = document.createElement('style');
      style.textContent = 'nextjs-portal{display:none !important}';
      document.head.appendChild(style);
    };
    inject();
  });
  return context;
}

/** Wait until React owns the element — see the header, item 1. */
export async function waitForHydration(page: Page, selector: string): Promise<void> {
  await page.waitForFunction(
    (sel: string) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      return Object.keys(el).some((key) => key.startsWith('__reactFiber$'));
    },
    selector,
    { timeout: 60_000 },
  );
}

/**
 * Sign in the way a person does.
 *
 * Not `addInitScript` with a token in localStorage: the session is TWO facts —
 * the localStorage key and the `vessel-token` cookie `middleware.ts` gates on —
 * and seeding one of them is how T079's redirect loop was possible in the first
 * place. Driving the form proves both are written, by the code that is supposed
 * to write them.
 */
export async function signIn(page: Page, user: E2eUser): Promise<void> {
  await page.goto('/login');
  await waitForHydration(page, '#email');
  await page.locator('#email').fill(user.email);
  await page.locator('#password').fill(user.password);

  // CLICK UNTIL THE FORM ANSWERS, and treat a refusal as an answer.
  //
  // `waitForHydration` is necessary and it is not sufficient: it proves React
  // owns the INPUT, and the handler being waited on is the FORM's. Under load
  // this suite has seen a click produce nothing at all — no request, no error
  // banner, no spinner, the button still reading "Sign In" a minute later —
  // which is the same shape T093a spent four runs on. Clicking a submit button
  // twice costs one extra `POST /auth/login`; not clicking it again costs the
  // eight assertions behind the session.
  //
  // A visible error banner throws with its own text, so a genuinely refused
  // sign-in reports what the server said rather than "timed out".
  await expect(async () => {
    const banner = page.locator('form [role="alert"]');
    if (await banner.count()) {
      throw new Error(`sign-in refused: ${(await banner.first().textContent())?.trim()}`);
    }
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForURL(/\/dashboard/, { timeout: 20_000 });
  }).toPass({ timeout: 90_000, intervals: [1_000] });
}

/** Open the workspace and wait until the hub has actually let this browser in.
 *  The gate opens on the first `workspace:joined` and never closes again, so
 *  the editor area appearing IS the join. */
export async function openWorkspace(page: Page, workspaceId: string): Promise<void> {
  await page.goto(`/project/${workspaceId}`);
  await expect(page.getByTestId('editor-area')).toBeVisible({ timeout: 120_000 });
}

/** What one browser is doing, and what it said while doing it. */
export interface Party {
  context: BrowserContext;
  page: Page;
  /** Console errors, collected for the log entry rather than asserted on: two
   *  are permanent here — headless Chromium has no microphone, and Monaco
   *  rejects a `Canceled` promise when a model is disposed. */
  consoleErrors: string[];
  /** Every frame this page SENT on its WebSocket, as text. The hub is the only
   *  thing that hears a `file:write`, so this is how a spec counts writes
   *  without a stub in the way. */
  sentFrames: string[];
  /** Anything the page tried to hand to the downloads folder. Ctrl+S used to
   *  put a copy of the file there (T085) and must never do so again. */
  downloads: string[];
}

/** A signed-in browser, wired for observation, with nothing intercepted. */
export async function openParty(browser: Browser, user: E2eUser): Promise<Party> {
  const context = await newContext(browser);
  const page = await context.newPage();

  const consoleErrors: string[] = [];
  const sentFrames: string[] = [];
  const downloads: string[] = [];

  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
  // Attached BEFORE the first navigation, because the socket opens as soon as
  // a workspace page mounts and a listener added afterwards has already missed
  // the join.
  page.on('websocket', (ws) => {
    ws.on('framesent', (frame) => {
      if (typeof frame.payload === 'string') sentFrames.push(frame.payload);
    });
  });
  page.on('download', (download) => downloads.push(download.suggestedFilename()));

  await signIn(page, user);
  return { context, page, consoleErrors, sentFrames, downloads };
}

/** How many frames of one event this page has sent. */
export function framesOf(party: Party, event: string): number {
  return party.sentFrames.filter((frame) => frame.includes(`"event":"${event}"`)).length;
}

export async function closeParty(party: Party | undefined, label: string): Promise<void> {
  if (!party) return;
  if (party.consoleErrors.length) {
    console.log(`[e2e] ${label} console errors: ${JSON.stringify(party.consoleErrors)}`);
  }
  await party.context.close();
}

// ── the workbench, read as a user would see it ───────────────────────────────

/** Every row the explorer is showing, off the tree the hub actually sent. */
export async function treeRows(
  page: Page,
): Promise<Array<{ path: string; isFolder: boolean }>> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="treeitem"]')).map((row) => ({
      path: row.id.replace(/^tree-row-/, ''),
      isFolder: row.getAttribute('aria-expanded') !== null,
    })),
  );
}

/** Wait for the explorer to have anything in it, and answer with the rows. */
export async function waitForTree(
  page: Page,
): Promise<Array<{ path: string; isFolder: boolean }>> {
  await expect
    .poll(async () => (await treeRows(page)).length, { timeout: 120_000 })
    .toBeGreaterThan(0);
  return treeRows(page);
}

/**
 * Every xterm screen on the page, by terminal id, AS THE EMULATOR DREW IT.
 *
 * Not the DOM: xterm renders the rows in view and no others, so a command whose
 * output has scrolled is in the buffer and not on the page. `registry.ts`
 * publishes the emulators on `window.__vesselTerminals` in development for
 * exactly this.
 */
export async function terminalScreens(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const registry = (
      window as unknown as {
        __vesselTerminals?: Record<
          string,
          {
            cols: number;
            rows: number;
            buffer: {
              active: {
                length: number;
                getLine(y: number): { translateToString(trim: boolean): string } | undefined;
              };
            };
          }
        >;
      }
    ).__vesselTerminals;
    const out: Record<string, string> = {};
    for (const [id, term] of Object.entries(registry ?? {})) {
      const buffer = term.buffer.active;
      const lines: string[] = [];
      for (let y = 0; y < buffer.length; y += 1) {
        lines.push(buffer.getLine(y)?.translateToString(true) ?? '');
      }
      out[id] = lines.join('\n');
    }
    return out;
  });
}

/** One emulator's screen. */
export async function terminalScreen(page: Page, terminalId: string): Promise<string> {
  return (await terminalScreens(page))[terminalId] ?? '';
}

/** The geometry the emulator believes it has — what `stty size` must agree with. */
export async function terminalGeometry(
  page: Page,
  terminalId: string,
): Promise<{ cols: number; rows: number }> {
  return page.evaluate((id: string) => {
    const registry = (
      window as unknown as {
        __vesselTerminals?: Record<string, { cols: number; rows: number }>;
      }
    ).__vesselTerminals;
    const term = registry?.[id];
    return { cols: term?.cols ?? 0, rows: term?.rows ?? 0 };
  }, terminalId);
}

/** The ids of the terminals whose tabs are on the page, in tab order. */
export async function terminalIds(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid^="terminal-tab-"]')).map((tab) =>
      (tab.getAttribute('data-testid') ?? '').replace('terminal-tab-', ''),
    ),
  );
}

/** Type at a terminal's pty. The helper textarea is xterm's own keyboard sink;
 *  clicking the screen alone does not always move focus to it. */
export async function typeInTerminal(
  page: Page,
  terminalId: string,
  text: string,
  { enter = true }: { enter?: boolean } = {},
): Promise<void> {
  const textarea = page.locator(
    `[data-testid="xterm-${terminalId}"] .xterm-helper-textarea`,
  );
  await textarea.focus();
  await page.keyboard.type(text);
  if (enter) await page.keyboard.press('Enter');
}

/**
 * Wait until the shell has drawn a prompt.
 *
 * A tab appears the moment the client asks for a terminal; the pty is created
 * by the hub some time afterwards, and bytes typed in between are answered
 * `no such terminal` and DROPPED — the pty never sees them, so the shell has
 * nothing to echo and the assertion fails ninety seconds later pointing at the
 * command rather than at the race. The prompt is the shell saying it is
 * listening, and it is what a person waits for too. It matters most right after
 * a resume, when `terminal:create` has a stopped container to wake first.
 */
export async function waitForPrompt(page: Page, terminalId: string): Promise<void> {
  await expect
    .poll(async () => terminalScreen(page, terminalId), {
      timeout: 120_000,
      intervals: [500],
    })
    .toMatch(/\$\s*$/m);
}

/** Wait for the prompt, then run a command. */
export async function runInTerminal(
  page: Page,
  terminalId: string,
  command: string,
): Promise<void> {
  await waitForPrompt(page, terminalId);
  await typeInTerminal(page, terminalId, command);
}

/**
 * Everything below NAMES THE FILE it is asking about, and none of it reads
 * `getEditors()[0]`.
 *
 * Two reasons, and the second one cost a run. Text and cursor both live in the
 * MODEL — `.view-lines` renders only the rows scrolled into view, so reading
 * either off the DOM answers a different question from the one being asked.
 * And "the editor" stops being a single thing the moment a group is split:
 * `getEditors()` then holds two, in no promised order, and an assertion that
 * takes the first one reports "the editor is empty" when what it means is "I
 * read the other pane". A model URI is `file:///app/<path>`, which is exactly
 * as specific as the question.
 */

/** The text Monaco holds for one path — all of it, not the visible rows. */
export async function modelText(page: Page, path: string): Promise<string> {
  return page.evaluate((wanted: string) => {
    const monaco = (
      window as unknown as {
        monaco?: {
          editor: {
            getModels(): Array<{ uri: { toString(): string }; getValue(): string }>;
          };
        };
      }
    ).monaco;
    const model = (monaco?.editor.getModels() ?? []).find(
      (candidate) => candidate.uri.toString() === `file:///app/${wanted}`,
    );
    return model?.getValue() ?? '';
  }, path);
}

/** The caret of the editor that is showing one path; `{0, 0}` if none is. */
export async function editorPositionFor(
  page: Page,
  path: string,
): Promise<{ lineNumber: number; column: number }> {
  return page.evaluate((wanted: string) => {
    const monaco = (
      window as unknown as {
        monaco?: {
          editor: {
            getEditors(): Array<{
              getModel(): { uri: { toString(): string } } | null;
              getPosition(): { lineNumber: number; column: number } | null;
            }>;
          };
        };
      }
    ).monaco;
    const editor = (monaco?.editor.getEditors() ?? []).find(
      (candidate) => candidate.getModel()?.uri.toString() === `file:///app/${wanted}`,
    );
    const position = editor?.getPosition();
    return { lineNumber: position?.lineNumber ?? 0, column: position?.column ?? 0 };
  }, path);
}

/**
 * Click into the editor showing one file, once one IS.
 *
 * A tab and a status bar appear as soon as the store knows the file is open;
 * the MODEL arrives with `file:content`, a round trip later, and Monaco is
 * bound to it later still. Typing inside that window puts the characters in
 * whatever model the editor is currently holding — which is how a run comes to
 * report "the file is empty" about a file it had just typed into. Waiting for
 * an editor to be bound to this path is the difference between testing the
 * application and testing the machine's mood.
 */
export async function clickIntoEditor(
  page: Page,
  path: string,
  groupId = 'left',
): Promise<void> {
  await expect.poll(async () => editorPaths(page), { timeout: 60_000 }).toContain(path);
  const lines = page
    .getByTestId(`editor-group-${groupId}`)
    .locator('.monaco-editor .view-lines')
    .first();

  // Click, then ASK THE EDITOR whether it has the caret, and click again if it
  // does not. Retrying a click is safe here — a second click into the same text
  // moves the caret and changes nothing else — and it is the difference between
  // a suite that types into the application and one that types into the body.
  await expect(async () => {
    await lines.click();
    expect(await editorHasFocus(page, path)).toBe(true);
  }).toPass({ timeout: 30_000, intervals: [500] });
}

/** Does the editor showing this file have the caret? */
export async function editorHasFocus(page: Page, path: string): Promise<boolean> {
  return page.evaluate((wanted: string) => {
    const monaco = (
      window as unknown as {
        monaco?: {
          editor: {
            getEditors(): Array<{
              getModel(): { uri: { toString(): string } } | null;
              hasTextFocus(): boolean;
            }>;
          };
        };
      }
    ).monaco;
    const editor = (monaco?.editor.getEditors() ?? []).find(
      (candidate) => candidate.getModel()?.uri.toString() === `file:///app/${wanted}`,
    );
    return editor?.hasTextFocus() ?? false;
  }, path);
}

/** Every path an editor on this page is currently bound to. */
export async function editorPaths(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const monaco = (
      window as unknown as {
        monaco?: {
          editor: {
            getEditors(): Array<{ getModel(): { uri: { toString(): string } } | null }>;
          };
        };
      }
    ).monaco;
    return (monaco?.editor.getEditors() ?? []).map((editor) =>
      (editor.getModel()?.uri.toString() ?? '').replace('file:///app/', ''),
    );
  });
}

// ── the preview iframe, and a file opened by its path ────────────────────────
//
// Both of these existed as private helpers inside single specs — `frameHtml` in
// `preview.spec.ts`, the explorer-click idiom copied between `editor.spec.ts`
// and `agent.spec.ts`. T111 needs both against a workspace whose tree it does
// not know in advance, so they move here rather than being copied a third time.

/**
 * The preview iframe's own frame, or `null` while it is not mounted.
 *
 * NOT `frameLocator`. The pane keys the iframe on `${reloadKey}:${src}`, so a
 * reload, a port change or a path change REMOUNTS the element — and the frame
 * is cross-origin (`<port>-<workspaceId>.live.vessel.localhost`) and
 * re-navigates on every HMR update. A handle taken once and held is a handle
 * pointing at a destroyed execution context. Every caller takes a fresh one.
 */
export async function previewFrame(page: Page): Promise<Frame | null> {
  const handle = await page.$('[data-testid="preview-frame"]');
  return (await handle?.contentFrame()) ?? null;
}

/** What the preview is actually showing, read from inside the frame. */
export interface PreviewSnapshot {
  title: string;
  text: string;
  html: string;
}

/**
 * The preview's title, visible text and markup — or three empty strings while
 * the frame is between navigations.
 *
 * The empty answer is deliberate and it is why every caller POLLS this rather
 * than asserting on one reading: a frame that is mid-navigation throws
 * "execution context was destroyed", which is a retry, not a failure. A page
 * being rebuilt by a dev server does that several times a minute.
 */
export async function previewSnapshot(page: Page): Promise<PreviewSnapshot> {
  const frame = await previewFrame(page);
  if (!frame) return { title: '', text: '', html: '' };
  try {
    return await frame.evaluate(() => ({
      title: document.title,
      text: document.body?.innerText ?? '',
      html: document.documentElement?.outerHTML ?? '',
    }));
  } catch {
    return { title: '', text: '', html: '' };
  }
}

/**
 * Open one file in the editor, given only its workspace-relative path.
 *
 * There is no quick-open in this application — `commands/defaults.ts` has
 * eighteen commands and none of them takes a path — so the only way in is the
 * one a person has: expand each folder on the way down, then click the file.
 * A spec that knows its fixture can click a single row; a spec driving a
 * workspace an AGENT built cannot, because it learns the path at runtime.
 *
 * The activity-bar button is a TOGGLE, so it is pressed only when the explorer
 * is not already showing — clicking it blind collapses the side bar half the
 * time.
 */
export async function openFileByPath(page: Page, path: string): Promise<void> {
  const explorer = page.getByTestId('activity-explorer');
  if ((await explorer.getAttribute('aria-pressed')) !== 'true') await explorer.click();
  await waitForTree(page);

  const segments = path.split('/');
  for (let depth = 1; depth < segments.length; depth += 1) {
    const folder = segments.slice(0, depth).join('/');
    const row = page.getByTestId(`tree-row-${folder}`);
    await expect(row).toBeVisible({ timeout: 60_000 });
    // `aria-expanded` is present on folders only, and it is the folder's own
    // answer about itself — clicking one that is already open closes it.
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click();
    await expect(
      page.getByTestId(`tree-row-${segments.slice(0, depth + 1).join('/')}`),
    ).toBeVisible({ timeout: 60_000 });
  }

  await page.getByTestId(`tree-row-${path}`).click();
  await expect(page.getByTestId(`tab-${path}`)).toBeVisible({ timeout: 60_000 });
  await clickIntoEditor(page, path);
}
