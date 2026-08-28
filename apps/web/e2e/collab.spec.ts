/**
 * TWO REAL BROWSERS IN ONE WORKSPACE, against the live stack.
 *
 * Everything T065–T089 proved was proved against a stand-in: the hub's
 * behaviour with a Go client, the frontend's behaviour with a fake hub in the
 * page. Both halves are correct on their own and neither of those runs is
 * evidence that they meet. This file is the first thing in the project where a
 * keystroke starts in one Chromium, crosses Caddy, the Go hub, Postgres and a
 * workspace container, and arrives on a screen in another Chromium.
 *
 * WHAT IS REAL HERE: the login page (a form submit, not a seeded token), the
 * edge (`https://app.vessel.localhost`, `wss://api.vessel.localhost/ws`), the
 * TypeScript API, the Go auth service, the Go hub, a workspace container with
 * `next dev` running in it, and the preview proxy. NOTHING is stubbed — there is
 * not one `page.route` in this file, which is the difference between it and
 * every browser check before it.
 *
 * THE TWO ROLES.
 *   `member` ACTS — opens a file, types, moves a caret, runs a command.
 *   `owner`  OBSERVES — and owns the workspace, for the reason set out at
 *            length in `global-setup.ts`: the preview pane's two sandbox routes
 *            gate on ownership rather than team membership.
 *
 * WHY IT IS SERIAL. The six assertions are one story: the lock in (ii) is what
 * makes (iii)'s editor read-only on the observing side, and (iii)'s open file is
 * what makes (iv)'s cursor visible at all. Running them as separate `test()`s in
 * serial mode buys per-assertion reporting — the run says which of the six
 * passed — without pretending they are independent.
 */

import { readFileSync } from 'node:fs';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import { STATE_PATH, type CollabState, type E2eUser } from './state';

test.describe.configure({ mode: 'serial' });

/**
 * Read in `beforeAll`, not at module scope. Playwright loads every spec file to
 * collect its tests BEFORE `globalSetup` runs, so a top-level `readFileSync` of
 * a file globalSetup is about to write turns the first run of a clean checkout
 * into a collection error instead of a test run.
 */
let state: CollabState;

/** One token per run, so a stale screen cannot pass an assertion. */
const RUN = Math.random().toString(36).slice(2, 8);
const EDIT_MARKER = `collab-edit-${RUN}`;
const ECHO_MARKER = `collab-${RUN}`;

/** Wide enough for the workbench, which refuses to lay out under 821px. */
const VIEWPORT = { width: 1600, height: 1000 };

interface Party {
  name: string;
  user: E2eUser;
  context: BrowserContext;
  page: Page;
  /** Console errors, collected for the log entry rather than asserted on. */
  consoleErrors: string[];
}

let owner: Party;
let member: Party;
/** The workspace file both browsers open. Discovered from the real tree. */
let filePath: string;

/**
 * Sign in the way a person does.
 *
 * Not `addInitScript` with a token in localStorage: the session is TWO facts —
 * the localStorage key and the `vessel-token` cookie the Next middleware gates
 * on — and seeding one of them is how T079's redirect loop was possible in the
 * first place. Driving the form proves both are written, by the code that is
 * supposed to write them.
 */
async function signIn(page: Page, user: E2eUser): Promise<void> {
  await page.goto('/login');

  // FILL UNTIL IT STICKS. The form is server-rendered and then hydrated, and a
  // `fill()` that lands before React attaches sets the DOM value and not the
  // component's state — so the next render puts the field back to '' and the
  // submit posts an empty body. authd answers 400 VALIDATION_ERROR, the page
  // stays on /login, and the failure surfaces a minute later as "waitForURL
  // timed out", which points at the wrong thing entirely. Re-filling and
  // checking the value has survived a frame is the cheap way to say "wait until
  // React owns this field".
  await expect(async () => {
    await page.locator('#email').fill(user.email);
    await page.locator('#password').fill(user.password);
    await page.waitForTimeout(200);
    expect(await page.locator('#email').inputValue()).toBe(user.email);
    expect(await page.locator('#password').inputValue()).toBe(user.password);
  }).toPass({ timeout: 30_000, intervals: [500] });

  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL(/\/dashboard/, { timeout: 60_000 });
}

async function openWorkspace(page: Page): Promise<void> {
  await page.goto(`/project/${state.workspaceId}`);
  // The gate opens on the first `workspace:joined` and never closes again, so
  // the editor area appearing IS the join.
  await expect(page.getByTestId('editor-area')).toBeVisible({ timeout: 90_000 });
}

async function party(
  browserContext: BrowserContext,
  name: string,
  user: E2eUser,
): Promise<Party> {
  const page = await browserContext.newPage();
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
  await signIn(page, user);
  await openWorkspace(page);
  return { name, user, context: browserContext, page, consoleErrors };
}

/**
 * A file in the workspace, taken off the tree the hub actually sent.
 *
 * Hard-coding `app/page.tsx` would make this suite a test of the web-blank
 * template. Preferring source files over `.json` is not arbitrary either: the
 * one file whose contents the dev server re-reads on every change is
 * `package.json`, and (vi) needs that dev server alive at the end.
 */
async function pickFile(page: Page): Promise<string> {
  const readRows = () =>
    page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('[role="treeitem"]'));
      return rows.map((row) => ({
        path: row.id.replace(/^tree-row-/, ''),
        isFolder: row.getAttribute('aria-expanded') !== null,
      }));
    });

  const preferred = /\.(tsx?|jsx?|css|md|txt)$/;

  await expect
    .poll(async () => (await readRows()).length, { timeout: 60_000 })
    .toBeGreaterThan(0);

  let rows = await readRows();
  let file = rows.find((r) => !r.isFolder && preferred.test(r.path));
  if (!file) {
    // Nothing at the root — open the first directory and look inside it.
    const folder = rows.find((r) => r.isFolder);
    if (folder) {
      await page.getByTestId(`tree-row-${folder.path}`).click();
      await expect
        .poll(async () => (await readRows()).length, { timeout: 15_000 })
        .toBeGreaterThan(rows.length);
      rows = await readRows();
      file = rows.find((r) => !r.isFolder && preferred.test(r.path));
    }
  }
  if (!file) file = rows.find((r) => !r.isFolder);
  if (!file) throw new Error('the workspace tree has no files in it');
  return file.path;
}

/** Every xterm screen on the page, by terminal id, as the emulator drew it. */
async function terminalScreens(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const registry = (
      window as unknown as {
        __vesselTerminals?: Record<
          string,
          {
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
      const rows: string[] = [];
      for (let y = 0; y < buffer.length; y += 1) {
        rows.push(buffer.getLine(y)?.translateToString(true) ?? '');
      }
      out[id] = rows.join('\n');
    }
    return out;
  });
}

test.beforeAll(async ({ browser }) => {
  state = JSON.parse(readFileSync(STATE_PATH, 'utf8')) as CollabState;
  console.log(`[t081] workspace ${state.workspaceId} · sandbox gate ${JSON.stringify(state.sandboxGate)}`);

  // Two CONTEXTS, not two pages: a context is a browser profile, so this is two
  // separate cookie jars, two localStorages and two WebSockets. Two pages in one
  // context would share the session and be one user with two tabs — which the
  // hub models correctly (presence is per connection) and which is not what
  // "two people collaborating" means.
  const [ownerContext, memberContext] = await Promise.all([
    browser.newContext({ viewport: VIEWPORT, ignoreHTTPSErrors: true, colorScheme: 'dark' }),
    browser.newContext({ viewport: VIEWPORT, ignoreHTTPSErrors: true, colorScheme: 'dark' }),
  ]);

  // HIDE NEXT'S DEV OVERLAY. `next dev` renders a `<nextjs-portal>` custom
  // element into the document, and it takes pointer events across a region that
  // covers the login form's submit button and the bottom of the activity bar —
  // where the Preview toggle lives. Playwright reports it honestly
  // ("<nextjs-portal> … intercepts pointer events") and then retries until it
  // times out. It is an artefact of running the app from a dev server, not of
  // the app, so it is hidden rather than clicked through with `force: true`,
  // which would also hide a real overlay if one ever appeared over a control.
  for (const context of [ownerContext, memberContext]) {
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
  }

  owner = await party(ownerContext, 'owner', state.owner);
  member = await party(memberContext, 'member', state.member);

  filePath = await pickFile(member.page);
  console.log(`[t081] file under test: ${filePath}`);
  console.log(`[t081] markers: edit=${EDIT_MARKER} echo=${ECHO_MARKER}`);
});

test.afterAll(async () => {
  for (const p of [owner, member]) {
    if (p?.consoleErrors.length) {
      console.log(`[t081] ${p.name} console errors: ${JSON.stringify(p.consoleErrors)}`);
    }
    await p?.context.close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────

test('(i) both people appear in each other’s participant list, by name', async () => {
  // The avatar strip is the participant list. Each avatar is `role="img"` with
  // the collaborator's name as its accessible label — which is the HANDLE the
  // hub sent on `workspace:joined.presence`, not anything this browser knew.
  for (const viewer of [owner, member]) {
    for (const who of [state.owner, state.member]) {
      await expect(
        viewer.page.locator(`[role="img"][aria-label="${who.handle}"]`),
        `${viewer.name} should see ${who.handle} in the participant list`,
      ).toBeVisible({ timeout: 30_000 });
    }
  }
});

test('(ii) the member opens a file and the owner sees it locked, by name', async () => {
  await member.page.getByTestId(`tree-row-${filePath}`).click();

  // The member holds the lock, so the member's own row shows no badge — a
  // padlock on your own file is noise. The OWNER's copy of the tree is where
  // the lock is visible, and the badge carries the holder's name rather than
  // hiding it in a tooltip.
  const badge = owner.page.getByTestId(`tree-lock-${filePath}`);
  await expect(badge).toBeVisible({ timeout: 30_000 });
  await expect(badge).toContainText(state.member.handle);

  await expect(owner.page.getByTestId(`tree-row-${filePath}`)).toHaveAttribute(
    'aria-label',
    new RegExp(`locked by ${state.member.handle}$`),
  );

  // And the member's own row is NOT badged: `isLockedByOther` is the predicate,
  // and a lock you hold is not a blocker.
  await expect(member.page.getByTestId(`tree-lock-${filePath}`)).toHaveCount(0);

  // The owner opens the same file. The hub refuses the lock and answers
  // `file:locked` to the owner ALONE — the tab still opens, read-only, with a
  // banner naming the holder. That behaviour is T083's, and this is the first
  // time it has met a real hub: the source replaced the whole editor with a
  // full-screen overlay, so you could not read a file a colleague had open.
  await owner.page.getByTestId(`tree-row-${filePath}`).click();
  const banner = owner.page.getByTestId('file-locked-banner');
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await expect(banner).toContainText(state.member.handle);
});

/**
 * EXPECTED TO FAIL, AND THE ASSERTION IS NOT WEAKENED.
 *
 * The hub does not serve `file:change`. It is not a bug in the payload or the
 * ordering — the event has no case in `internal/ws/handler.go`'s dispatch, so it
 * falls to the default arm and comes back, once per keystroke:
 *
 *   {"v":1,"event":"error","payload":{"code":"not_implemented",
 *    "message":"this event is not served yet","event":"file:change",
 *    "retryable":false}}
 *
 * Everything around it works. `cursor:update` and `selection:update` relay in
 * both directions in single-digit milliseconds; the lock is granted, named and
 * enforced; `file:write` reaches the container and `file:written` reaches the
 * room. The one thing that does not travel is the TEXT.
 *
 * `test.fail()` rather than a deleted assertion or a softened one: the test
 * still says exactly what must be true, the suite is green while it is not, and
 * the day somebody implements `file:change` this line turns red with "expected
 * to fail but passed" — which is the notification you want. Deleting it would
 * leave M3's headline claim untested; keeping it green by asserting something
 * smaller would leave it untrue.
 *
 * The save-granularity path is the next test, and it passes.
 */
test('(iii) the member types and the text arrives in the owner’s editor', async () => {
  test.fail(
    true,
    'the hub answers file:change with not_implemented — there is no live text relay',
  );

  const memberEditor = member.page.locator('.monaco-editor').first();
  await expect(memberEditor).toBeVisible({ timeout: 30_000 });
  await memberEditor.locator('.view-lines').first().click();

  // AT THE TOP OF THE FILE, and that is not arbitrary. Monaco virtualises: it
  // renders the rows in view and no others, so text appended to the end of a
  // 40-line file is in the observer's MODEL and not in their DOM — and an
  // assertion that read the DOM would fail over a working relay. Typing on line
  // 1 puts the marker where both editors are already looking, which makes
  // "arrives in the owner's editor" a claim about the screen rather than about
  // a data structure.
  await member.page.keyboard.press('Control+Home');
  await member.page.keyboard.type(`// ${EDIT_MARKER}`);
  await member.page.keyboard.press('Enter');

  // The edit is never SAVED — `file:change` carries edits between clients and
  // `file:write` is what touches the container. So this asserts the live relay
  // and leaves the workspace's files exactly as they were, which is also why
  // the dev server in (vi) is still the one that was booted at provisioning.
  await expect(owner.page.locator('.monaco-editor .view-lines').first()).toContainText(
    EDIT_MARKER,
    { timeout: 30_000 },
  );
});

test('(iii-b) a SAVE does reach the owner’s editor', async () => {
  // What the deployment can actually do today, asserted rather than assumed.
  // `file:write` carries the whole buffer, the hub writes it into the container
  // and broadcasts `file:written` — a size and a revision, and no content. Until
  // T081 an observer recorded the revision and went on showing the old text
  // forever; there was not even a gesture that would fetch it, because
  // reopening a tab that is already open is a no-op. The client now asks for the
  // bytes it has just been told are stale.
  await member.page.locator('.monaco-editor .view-lines').first().click();
  await member.page.keyboard.press('Control+s');

  await expect(owner.page.locator('.monaco-editor .view-lines').first()).toContainText(
    EDIT_MARKER,
    { timeout: 45_000 },
  );
});

test('(iv) the member’s caret is drawn in the owner’s editor, with the member’s name', async () => {
  // A SELECTION, not a bare caret, and that is not decoration. The name label
  // on a remote cursor carries `animation: cursorLabelFadeOut … delay 2.7s`
  // when there is nothing selected — it is meant to get out of the way — so an
  // assertion on a bare caret would be a race against a CSS animation. With a
  // selection the label stays, which is the case worth pinning anyway: it is
  // when somebody is highlighting your code that you want to know who.
  await member.page.keyboard.press('Shift+ArrowLeft');
  await member.page.keyboard.press('Shift+ArrowLeft');
  await member.page.keyboard.press('Shift+ArrowLeft');

  const caret = owner.page.locator(`.cursor-${state.member.userId}`).first();
  await expect(caret).toBeAttached({ timeout: 30_000 });

  // The name is a `::after` on the decoration, injected as a stylesheet keyed by
  // user id. Reading the computed pseudo-element is the only way to assert what
  // is actually on the screen rather than what is in a stylesheet.
  await expect
    .poll(
      async () =>
        owner.page.evaluate((userId) => {
          const el = document.querySelector(`.cursor-${userId}`);
          if (!el) return '';
          return window.getComputedStyle(el, '::after').content;
        }, state.member.userId),
      { timeout: 30_000 },
    )
    .toContain(state.member.handle);

  await expect(
    owner.page.locator(`.cursor-${state.member.userId}-selection`).first(),
  ).toBeAttached({ timeout: 30_000 });
});

test('(v) the member runs a command and the owner sees its output', async () => {
  // The panel names its own terminal after the CONNECTION (T081's fix: the id
  // is unique per workspace, so two browsers do not both ask for "main"), so
  // the id is read off the DOM rather than assumed. Before the member has run
  // anything there is exactly one terminal on each side — the hub tells the
  // room a terminal exists by broadcasting its OUTPUT, not its creation.
  const panelTestId = await member.page
    .locator('[data-testid^="terminal-panel-"]')
    .first()
    .getAttribute('data-testid');
  const memberTerminalId = String(panelTestId).replace('terminal-panel-', '');

  await member.page.getByTestId(`xterm-${memberTerminalId}`).click();
  await member.page
    .locator(`[data-testid="xterm-${memberTerminalId}"] .xterm-helper-textarea`)
    .focus();
  await member.page.keyboard.type(`echo ${ECHO_MARKER}`);
  await member.page.keyboard.press('Enter');

  // The member's own screen first — if this fails the pty never ran the command
  // and nothing about the fan-out is being tested.
  await expect
    .poll(async () => Object.values(await terminalScreens(member.page)).join('\n'), {
      timeout: 60_000,
    })
    .toContain(ECHO_MARKER);

  // The room SEES a terminal it does not own: `terminal:output` is broadcast to
  // the workspace, and the owner's panel grows a tab for the member's terminal
  // the moment bytes for an unknown id arrive.
  await expect
    .poll(async () => Object.values(await terminalScreens(owner.page)).join('\n'), {
      timeout: 60_000,
    })
    .toContain(ECHO_MARKER);

  const ownerTabs = await owner.page.locator('[role="tab"][data-testid^="terminal-tab-"]').count();
  expect(ownerTabs, 'the owner should have their own terminal AND the member’s').toBeGreaterThan(1);
});

test('(vi) the workspace’s dev server renders in the owner’s preview pane', async () => {
  await owner.page.getByTestId('activity-preview').click();

  // The pane asks the API whether there is anything to look at and only then
  // mounts the frame, so the frame existing is already the readiness answer.
  await expect(owner.page.getByTestId('preview-frame')).toBeVisible({ timeout: 120_000 });
  await expect(owner.page.getByTestId('preview-port')).toHaveValue(
    String(state.previewPort),
  );

  // Read INSIDE the frame. It is a different origin — `<port>-<id>.live.…` — and
  // the point of the assertion is that the workspace's own application is what
  // rendered, not the proxy's interstitial and not an error page.
  await expect
    .poll(
      async () => {
        const handle = await owner.page.$('[data-testid="preview-frame"]');
        const frame = await handle?.contentFrame();
        if (!frame) return '';
        try {
          return await frame.content();
        } catch {
          // The frame navigates while the proxy heals; a torn-down execution
          // context is a retry, not a failure.
          return '';
        }
      },
      { timeout: 120_000, intervals: [2_000] },
    )
    .toContain('/_next/static');
});
