/**
 * A REAL PTY IN THE WORKSPACE CONTAINER, DRAWN BY REAL xterm.js.
 *
 * Everything asserted here is read off the EMULATOR'S BUFFER
 * (`term.buffer.active.getLine(y).translateToString(true)`) rather than off the
 * DOM, because xterm renders the rows in view and no others: a command whose
 * output has scrolled is on the screen in every sense that matters and is not
 * in the document. `components/terminal/registry.ts` publishes the emulators on
 * `window.__vesselTerminals` in development for exactly this.
 *
 * THE FULL-SCREEN APP is the assertion this file exists for. The terminal used
 * to be a React list with a `sanitizeTerminalOutput` whose catch-all CSI arm
 * deleted every cursor-addressing sequence there is — so `top`, `vim`, `less`
 * and anything else that paints a screen arrived as a growing pile of
 * half-drawn frames. `top` is what this workspace image has: `vim`, `vi`,
 * `nano` and `less` are all absent from `vessel/sandbox-base:dev`, which is
 * itself worth knowing and is written up in the log. It exercises the same
 * machinery — alternate screen, cursor addressing, a repainting frame, and a
 * clean exit back to the shell.
 */

import { expect, test, type Page } from '@playwright/test';

import {
  closeParty,
  ensureAwake,
  framesOf,
  openParty,
  openWorkspace,
  readState,
  terminalGeometry,
  terminalIds,
  terminalScreen,
  runInTerminal,
  typeInTerminal,
  type Party,
} from './support';
import type { E2eState } from './state';

test.describe.configure({ mode: 'serial' });

let state: E2eState;
let party: Party;
let page: Page;

const RUN = Math.random().toString(36).slice(2, 8);
const ECHO = `terminal-${RUN}`;
const AFTER_TOP = `after-top-${RUN}`;

/** The terminal this spec opens for itself, so it never fights the one the
 *  panel creates on mount for the file/save specs. */
let secondId = '';

/** `stty size` prints "<rows> <cols>" on a line of its own. */
function sttySize(screen: string): string | null {
  const lines = screen.split('\n').map((line) => line.trim());
  const sizes = lines.filter((line) => /^\d+\s+\d+$/.test(line));
  return sizes.length ? sizes[sizes.length - 1] : null;
}

test.beforeAll(async ({ browser }) => {
  state = readState();
  await ensureAwake(state);
  party = await openParty(browser, state.owner);
  page = party.page;
  await openWorkspace(page, state.workspaceId);
  // The panel opens with one terminal already asked for — the hub is told a
  // terminal exists by `terminal:create`, and the id carries the first eight
  // characters of this connection's id so two browsers in one workspace do not
  // both ask for "main" (which the hub refuses as a conflict).
  await expect
    .poll(async () => (await terminalIds(page)).length, { timeout: 120_000 })
    .toBeGreaterThan(0);
});

test.afterAll(async () => {
  await closeParty(party, 'owner');
});

test('a new terminal is a new tab and a new pty', async () => {
  const before = await terminalIds(page);
  await page.getByTestId('terminal-new').click();

  await expect.poll(async () => (await terminalIds(page)).length, { timeout: 60_000 }).toBe(
    before.length + 1,
  );
  secondId = (await terminalIds(page)).find((id) => !before.includes(id)) ?? '';
  expect(secondId).not.toBe('');

  await expect(page.getByTestId(`terminal-tab-${secondId}`)).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByTestId(`xterm-${secondId}`)).toBeVisible();
});

test('a command runs in the container and its output is drawn', async () => {
  await runInTerminal(page, secondId, `echo ${ECHO}`);

  await expect
    .poll(async () => terminalScreen(page, secondId), { timeout: 90_000 })
    .toContain(ECHO);
});

test('a full-screen application paints, and quits cleanly back to the shell', async () => {
  await runInTerminal(page, secondId, 'top');

  // `top`'s header. A terminal that could not carry cursor addressing would
  // show this once and then pile the next frame underneath it; a terminal that
  // could not carry the alternate screen would never lose it again.
  await expect
    .poll(async () => terminalScreen(page, secondId), { timeout: 90_000 })
    .toMatch(/Tasks:|%Cpu|load average/);

  // `q` is top's quit key and it is NOT followed by Enter — a byte, straight to
  // the pty, which is the whole point of having dropped the browser-side line
  // editor T087 deleted.
  await typeInTerminal(page, secondId, 'q', { enter: false });

  // "Cleanly" means the shell is still there and still interactive afterwards,
  // which is a stronger claim than "the header went away".
  await runInTerminal(page, secondId, `echo ${AFTER_TOP}`);
  await expect
    .poll(async () => terminalScreen(page, secondId), { timeout: 90_000 })
    .toContain(AFTER_TOP);
});

test('resizing the pane resizes the pty — `stty size` agrees with the emulator', async () => {
  const before = await terminalGeometry(page, secondId);
  expect(before.cols).toBeGreaterThan(0);

  await runInTerminal(page, secondId, 'stty size');
  await expect
    .poll(async () => sttySize(await terminalScreen(page, secondId)), { timeout: 90_000 })
    .toBe(`${before.rows} ${before.cols}`);

  const resizesBefore = framesOf(party, 'terminal:resize');

  // Collapse the side bar by clicking the icon that is already selected — the
  // activity bar's buttons are toggles, not radio options. The panel gets 260
  // more pixels, `fit()` runs off a debounced ResizeObserver, and the pty is
  // told once.
  await page.getByTestId('activity-explorer').click();
  await expect(page.getByTestId('side-bar')).toHaveCount(0);

  await expect
    .poll(async () => (await terminalGeometry(page, secondId)).cols, { timeout: 60_000 })
    .toBeGreaterThan(before.cols);
  expect(framesOf(party, 'terminal:resize')).toBeGreaterThan(resizesBefore);

  const after = await terminalGeometry(page, secondId);
  await runInTerminal(page, secondId, 'stty size');
  // THE ASSERTION. The process inside the container believes the same geometry
  // the emulator is drawing — which is what makes a full-screen program lay
  // itself out correctly after a resize instead of wrapping into nonsense.
  await expect
    .poll(async () => sttySize(await terminalScreen(page, secondId)), { timeout: 90_000 })
    .toBe(`${after.rows} ${after.cols}`);

  await page.getByTestId('activity-explorer').click();
  await expect(page.getByTestId('side-bar')).toBeVisible();
});

test('closing a terminal takes its tab and its emulator with it', async () => {
  const before = await terminalIds(page);

  // The × only appears on hover (`opacity-0 group-hover:opacity-100`), so the
  // gesture is hover-then-click and the two have to happen to the same tab in
  // the same frame. On a loaded machine the strip can re-render between them and
  // the click lands on nothing at all. Retried until the tab is gone, which is
  // the state being asserted anyway; a second close of a tab that has already
  // closed is not reachable, because the `if` above only clicks while it exists.
  await expect(async () => {
    const tab = page.getByTestId(`terminal-tab-${secondId}`);
    if (await tab.count()) {
      await tab.hover();
      await page.getByTestId(`terminal-close-${secondId}`).click();
    }
    expect(await terminalIds(page)).not.toContain(secondId);
  }).toPass({ timeout: 60_000, intervals: [2_000] });

  expect((await terminalIds(page)).length).toBe(before.length - 1);
  await expect(page.getByTestId(`xterm-${secondId}`)).toHaveCount(0);
});
