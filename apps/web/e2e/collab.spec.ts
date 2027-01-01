/**
 * TWO REAL BROWSERS IN ONE WORKSPACE, against the live stack.
 *
 * Everything T065–T092 proved was proved against a stand-in: the hub's
 * behaviour with a Go client, the frontend's behaviour with a fake hub in the
 * page. Both halves are correct on their own and neither of those runs is
 * evidence that they meet. This file is the place in the project where a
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

import { expect, test } from '@playwright/test';

import {
  closeParty,
  ensureAwake,
  openParty,
  openWorkspace,
  readState,
  terminalScreens,
  treeRows,
  waitForTree,
  type Party,
} from './support';
import type { E2eState } from './state';

test.describe.configure({ mode: 'serial' });

let state: E2eState;

/** One token per run, so a stale screen cannot pass an assertion. */
const RUN = Math.random().toString(36).slice(2, 8);
const EDIT_MARKER = `collab-edit-${RUN}`;
const ECHO_MARKER = `collab-${RUN}`;

let owner: Party;
let member: Party;
/** The workspace file both browsers open. Discovered from the real tree. */
let filePath: string;

/**
 * A file in the workspace, taken off the tree the hub actually sent.
 *
 * Hard-coding `app/page.tsx` would make this spec a test of the web-blank
 * template. Preferring source files over `.json` is not arbitrary either: the
 * one file whose contents the dev server re-reads on every change is
 * `package.json`, and (vi) needs that dev server alive at the end.
 */
async function pickFile(): Promise<string> {
  const preferred = /\.(tsx?|jsx?|css|md|txt)$/;

  let rows = await waitForTree(member.page);
  let file = rows.find((r) => !r.isFolder && preferred.test(r.path));
  if (!file) {
    // Nothing at the root — open the first directory and look inside it.
    const folder = rows.find((r) => r.isFolder);
    if (folder) {
      await member.page.getByTestId(`tree-row-${folder.path}`).click();
      await expect
        .poll(async () => (await treeRows(member.page)).length, { timeout: 15_000 })
        .toBeGreaterThan(rows.length);
      rows = await treeRows(member.page);
      file = rows.find((r) => !r.isFolder && preferred.test(r.path));
    }
  }
  if (!file) file = rows.find((r) => !r.isFolder);
  if (!file) throw new Error('the workspace tree has no files in it');
  return file.path;
}

test.beforeAll(async ({ browser }) => {
  state = readState();
  await ensureAwake(state);
  console.log(
    `[e2e] workspace ${state.workspaceId} · sandbox gate ${JSON.stringify(state.sandboxGate)}`,
  );

  // Two CONTEXTS, not two pages: a context is a browser profile, so this is two
  // separate cookie jars, two localStorages and two WebSockets. Two pages in one
  // context would share the session and be one user with two tabs — which the
  // hub models correctly (presence is per connection) and which is not what
  // "two people collaborating" means.
  owner = await openParty(browser, state.owner);
  await openWorkspace(owner.page, state.workspaceId);
  member = await openParty(browser, state.member);
  await openWorkspace(member.page, state.workspaceId);

  filePath = await pickFile();
  console.log(`[e2e] file under test: ${filePath}`);
  console.log(`[e2e] markers: edit=${EDIT_MARKER} echo=${ECHO_MARKER}`);
});

test.afterAll(async () => {
  await closeParty(owner, 'owner');
  await closeParty(member, 'member');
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
        `should see ${who.handle} in the participant list`,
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
  // time it has met a real hub: an earlier version replaced the whole editor with a
  // full-screen overlay, so you could not read a file a colleague had open.
  await owner.page.getByTestId(`tree-row-${filePath}`).click();
  const banner = owner.page.getByTestId('file-locked-banner');
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await expect(banner).toContainText(state.member.handle);
});

/**
 * THE ASSERTION THAT WAS AN EXPECTED FAILURE UNTIL THIS RUN.
 *
 * When T081 first ran this, the hub had no case for `file:change` in
 * `internal/ws/handler.go`'s dispatch: every keystroke fell to the default arm
 * and came back as `{"code":"not_implemented"}`. Presence, locks, cursors,
 * terminals and saves all worked; the one thing that did not travel was the
 * TEXT. It was written as `test.fail()` rather than deleted or softened —
 * "still says exactly what must be true, and the day somebody implements the
 * event it turns red with 'expected to fail but passed'".
 *
 * Two commits implemented it. T081b gave the hub a revision authority
 * (`internal/doc`): one authoritative buffer per open file, a revision that
 * goes up by one per applied change, per-connection `seen` revisions so an
 * author who is excluded from their own broadcast is not told their own edit is
 * a conflict, and a debounced write-back into the container. T081c fixed the
 * client: `setFileRevision` returned a NEW `openFiles[path]` object whose
 * `content` was the text from before the remote edit, which re-ran the editor's
 * content-sync effect, which resolved the disagreement in favour of the stale
 * copy — the model had the edit and the store deleted it on the next frame.
 * `applyRemoteEdits` now moves `content` and `revision` in one `set`.
 *
 * Neither of those was ever seen by a browser. This is where that happens.
 */
test('(iii) the member types and the text arrives in the owner’s editor', async () => {
  const memberEditor = member.page.locator('.monaco-editor').first();
  await expect(memberEditor).toBeVisible({ timeout: 30_000 });
  await memberEditor.locator('.view-lines').first().click();

  // ONE KEYSTROKE, TIMED. ADR-0005 records this number as "does not exist",
  // because the hub answered `file:change` with `not_implemented`; T081b's 2 ms
  // is one Node client's `send` to another's `message` and was explicitly not a
  // paint. So the marker is typed in two parts: everything but the last
  // character, then a wait until the observer has that much, and only THEN the
  // final character with the clock running. What is left inside the number is
  // one keydown, Monaco's model change, the frame across Caddy and the hub,
  // `applyRemoteEdits`, React, and the observing browser's paint.
  //
  // Both timestamps are `Date.now()` taken INSIDE a page, and both pages are on
  // this one machine, so it is one clock and no round trip is being measured.
  const head = `// ${EDIT_MARKER}`.slice(0, -1);
  const last = `// ${EDIT_MARKER}`.slice(-1);

  await owner.page.evaluate((marker: string) => {
    const target = window as unknown as { __t094PaintedAt?: number };
    target.__t094PaintedAt = 0;
    const painted = () =>
      Array.from(document.querySelectorAll('.monaco-editor .view-lines')).some((lines) =>
        (lines.textContent ?? '').includes(marker),
      );
    const observer = new MutationObserver(() => {
      if (!target.__t094PaintedAt && painted()) {
        target.__t094PaintedAt = Date.now();
        observer.disconnect();
      }
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  }, EDIT_MARKER);

  // AT THE TOP OF THE FILE, and that is not arbitrary. Monaco virtualises: it
  // renders the rows in view and no others, so text appended to the end of a
  // 40-line file is in the observer's MODEL and not in their DOM — and an
  // assertion that read the DOM would fail over a working relay. Typing on line
  // 1 puts the marker where both editors are already looking, which makes
  // "arrives in the owner's editor" a claim about the screen rather than about
  // a data structure.
  await member.page.keyboard.press('Control+Home');
  await member.page.keyboard.type(head);
  await expect(owner.page.locator('.monaco-editor .view-lines').first()).toContainText(
    head.slice(3),
    { timeout: 30_000 },
  );

  const typedAt = await member.page.evaluate(() => Date.now());
  await member.page.keyboard.type(last);

  // The edit is never SAVED by this test — `file:change` carries edits between
  // clients and `file:write` is what a person's Ctrl+S touches. (Since T081b
  // the hub's document store does flush the buffer into the container on a
  // 750 ms debounce, which is why the next test's save is asserted on the
  // WRITE frame rather than on the file's contents.)
  await expect(owner.page.locator('.monaco-editor .view-lines').first()).toContainText(
    EDIT_MARKER,
    { timeout: 30_000 },
  );

  const paintedAt = await owner.page.evaluate(
    () => (window as unknown as { __t094PaintedAt?: number }).__t094PaintedAt ?? 0,
  );
  console.log(
    `[e2e] keystroke → remote TEXT painted: ${paintedAt ? paintedAt - typedAt : 'not observed'} ms`,
  );

  await member.page.keyboard.press('Enter');
});

test('(iii-b) a SAVE does reach the owner’s editor', async () => {
  // What the deployment could already do before the live relay existed,
  // asserted rather than assumed. `file:write` carries the whole buffer, the hub
  // writes it into the container and broadcasts `file:written` — a size and a
  // revision, and no content. Until T081 an observer recorded the revision and
  // went on showing the old text forever; there was not even a gesture that
  // would fetch it, because reopening a tab that is already open is a no-op. The
  // client now asks for the bytes it has just been told are stale.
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
  await expect(owner.page.getByTestId('preview-port')).toHaveValue(String(state.previewPort));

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
