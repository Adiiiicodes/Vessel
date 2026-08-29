/**
 * THE DASHBOARD, THE WORKBENCH SHELL, AND THE TEMPLATE'S OWN FILES.
 *
 * The path a person takes: sign in, find the workspace on the dashboard, click
 * it, and get an IDE with the container's real file tree in it. Every fact
 * asserted here comes off the wire — the card is rendered from `GET
 * /workspaces`, the tree is `file:tree` answered by the hub walking the
 * container's `/app`.
 *
 * WHY THIS SPEC DOES NOT CLICK "NEW WORKSPACE". It could: the control is real
 * in development and `handleCreateWorkspace` posts the same `POST
 * /dev/workspaces` the fixture used. But that route boots a container — 135 to
 * 235 seconds, measured — on a host at 94% of its disk, and it is rate limited
 * to about four an hour; a suite that spends one of those four on every run has
 * three left for the humans working on the machine, and would leak a container
 * per run unless it also deleted it. So the assertion is that the control is
 * there, enabled, and is the development branch rather than the "arrives in M5"
 * sentence — and the workspace the suite actually opens is the one
 * `globalSetup` provisioned, which was created through that same route.
 */

import { expect, test, type Page } from '@playwright/test';

import { closeParty, ensureAwake, openParty, readState, waitForTree, type Party } from './support';
import type { E2eState } from './state';

test.describe.configure({ mode: 'serial' });

let state: E2eState;
let party: Party;
let page: Page;

/** Files `web-blank` stages into every workspace it makes. Not a guess: this
 *  is the set T093's walkthrough read off a freshly provisioned container. */
const TEMPLATE_FILES = ['package.json', 'next.config.mjs', 'tsconfig.json'];

test.beforeAll(async ({ browser }) => {
  state = readState();
  await ensureAwake(state);
  party = await openParty(browser, state.owner);
  page = party.page;
});

test.afterAll(async () => {
  await closeParty(party, 'owner');
});

test('the dashboard lists the workspace this run provisioned', async () => {
  await expect(page.getByRole('heading', { name: 'All workspaces' })).toBeVisible();

  // By NAME. `GET /workspaces` is the route T077 added and T093a pointed the
  // page at — owned and team-shared workspaces in one array, each tagged with
  // its `access`. Finding the card by the title `globalSetup` asked for is what
  // makes this an assertion about this workspace rather than about any card.
  const card = page.getByRole('button', { name: new RegExp(state.title) });
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card).toContainText('yours');
});

test('the development branch of "New workspace" is what renders', async () => {
  const button = page.getByRole('button', { name: /new workspace/i });
  await expect(button).toBeVisible();
  await expect(button).toBeEnabled();
  // The other branch is a sentence, not a disabled button pretending the
  // feature is one click away. Asserting its absence is what says which branch
  // this deployment is on.
  await expect(page.getByText(/arrives in M5/i)).toHaveCount(0);
});

test('clicking the card opens the workbench, and the explorer holds the container’s files', async () => {
  await page.getByRole('button', { name: new RegExp(state.title) }).click();
  await page.waitForURL(new RegExp(`/project/${state.workspaceId}`), { timeout: 60_000 });

  // The gate opens on the first `workspace:joined` and never closes again, so
  // the editor area appearing IS the join.
  await expect(page.getByTestId('editor-area')).toBeVisible({ timeout: 120_000 });

  const rows = await waitForTree(page);
  const paths = rows.map((row) => row.path);
  for (const file of TEMPLATE_FILES) {
    expect(paths, `web-blank stages ${file}`).toContain(file);
  }
  expect(rows.filter((row) => row.isFolder).length).toBeGreaterThan(0);
  expect(rows.length).toBeGreaterThanOrEqual(10);
});

test('the workbench shell is all there: activity bar, side bar, panel, status bar', async () => {
  // ACTIVITY BAR. Six destinations plus the preview toggle, each an
  // `aria-pressed` BUTTON rather than a tab — they toggle a region, and a
  // screen reader announcing "tab 1 of 6" for a control that collapses would
  // be a lie.
  await expect(page.getByTestId('activity-bar')).toBeVisible();
  for (const view of ['explorer', 'search', 'scm', 'agent', 'voice', 'notes']) {
    await expect(page.getByTestId(`activity-${view}`)).toBeVisible();
  }
  await expect(page.getByTestId('activity-explorer')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('activity-preview')).toHaveAttribute('aria-pressed', 'false');

  // SIDE BAR, and the collapse that could not happen before T084: the page had
  // `const [showFileExplorer] = useState(true)` — state with no setter, read in
  // four conditions that could therefore never be true.
  await expect(page.getByTestId('side-bar')).toBeVisible();
  await page.keyboard.press('Control+b');
  await expect(page.getByTestId('side-bar')).toHaveCount(0);
  await page.keyboard.press('Control+b');
  await expect(page.getByTestId('side-bar')).toBeVisible();

  // PANEL. Three tabs, and selecting one is what the tablist is for.
  await expect(page.getByTestId('panel')).toBeVisible();
  await expect(page.getByTestId('panel-tab-terminal')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('panel-tab-output').click();
  await expect(page.getByTestId('panel-tab-output')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('panel-tab-problems').click();
  await expect(page.getByTestId('panel-tab-problems')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('panel-tab-terminal').click();

  // STATUS BAR. The connection and the container are two different facts and
  // the bar used to conflate them into one string; the language segment used to
  // render the word "Language:" and nothing after it.
  await expect(page.getByTestId('status-connection')).toContainText('Connected');
  await expect(page.getByTestId('status-container')).toBeVisible();

  await page.getByTestId('tree-row-package.json').click();
  await expect(page.getByTestId('status-file')).toContainText('package.json');
  // A REAL language, from the file that is open — not the `plaintext` default.
  // `toContainText`, because the segment carries a visually hidden "Current
  // language:" for a screen reader in front of the value.
  await expect(page.getByTestId('status-language')).toContainText('json');
  await expect(page.getByTestId('status-cursor')).toContainText('Ln 1');
});

test('the explorer is a tree you can drive from the keyboard', async () => {
  // ONE TAB STOP, and `aria-activedescendant` for the rest, per the ARIA tree
  // pattern — making every row focusable puts a thousand-file workspace between
  // the explorer and the editor.
  const tree = page.getByTestId('file-tree');
  const focused = () => tree.getAttribute('aria-activedescendant');

  await tree.focus();
  await page.keyboard.press('ArrowDown');
  const first = await focused();
  expect(first).toMatch(/^tree-row-/);

  await page.keyboard.press('ArrowDown');
  expect(await focused()).not.toBe(first);

  // TYPE-AHEAD, which searches from the row AFTER the focused one, matches the
  // NAME rather than the path, and forgets what you typed after 800 ms.
  await page.keyboard.press('p');
  await expect.poll(focused).toMatch(/^tree-row-package/);

  // THE BUFFER IS THE POINT, so it has to be allowed to empty. Type-ahead
  // accumulates for 800 ms of silence and then forgets; typing `ts` straight
  // after the `p` above searches for `pts`, matches nothing, and leaves the
  // focus exactly where it was — which is the mechanism working, read as a
  // failure. Nine hundred milliseconds is the reset, and waiting for it is
  // itself an assertion about the reset.
  await page.waitForTimeout(900);

  // TWO letters, which is a different claim: the buffer accumulates rather than
  // restarting on each keystroke, so `ts` finds `tsconfig.json` and not
  // `tailwind.config.ts`.
  await page.keyboard.type('ts');
  await expect.poll(focused).toBe('tree-row-tsconfig.json');

  // ArrowRight on a closed folder expands it; ArrowLeft closes it again. The
  // rows that appear are the tree being PATCHED, not refetched.
  //
  // The pause before every type-ahead probe is the same 800 ms buffer as above:
  // an `a` typed straight after `ts` searches for `tsa`, matches nothing, and
  // leaves the focus where it was.
  await page.waitForTimeout(900);
  await page.keyboard.press('a');
  await expect.poll(focused).toBe('tree-row-app');
  const collapsed = (await waitForTree(page)).length;
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await waitForTree(page)).length).toBeGreaterThan(collapsed);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await waitForTree(page)).length).toBe(collapsed);

  // Enter opens the focused file, which is the whole point of the keyboard.
  await page.waitForTimeout(900);
  await page.keyboard.type('ts');
  await expect.poll(focused).toBe('tree-row-tsconfig.json');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tab-tsconfig.json')).toBeVisible({ timeout: 60_000 });
});

test('the whole workbench is painted from one palette, and themes are lazy', async () => {
  const theme = await page.evaluate(() => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    const backgroundOf = (selector: string) => {
      const element = document.querySelector(selector);
      return element ? getComputedStyle(element).backgroundColor : '';
    };
    return {
      classes: Array.from(root.classList),
      bgRgb: style.getPropertyValue('--vessel-bg-rgb').trim(),
      surface: style.getPropertyValue('--vessel-surface').trim(),
      sideBar: backgroundOf('[data-testid="side-bar"]'),
      activityBar: backgroundOf('[data-testid="activity-bar"]'),
      panel: backgroundOf('[data-testid="panel"]'),
      // T092's number, taken the same way: nothing under `monaco-themes` should
      // have been fetched before somebody chooses a theme. Fifty-three of them
      // used to be `require`d and `defineTheme`d before Monaco was allowed to
      // render, and paid for again on every remount.
      themeModules: performance
        .getEntriesByType('resource')
        .filter((entry) => entry.name.includes('monaco-themes')).length,
    };
  });

  // The mode is a class on the ROOT, set from the chosen editor theme — not
  // from `prefers-color-scheme`, because the workbench's theme is a property of
  // the application and not of the operating system.
  expect(theme.classes).toContain('dark');
  expect(theme.bgRgb, 'the palette is three channels, for Tailwind alpha').toMatch(
    /^\d+\s+\d+\s+\d+$/,
  );
  const channels = theme.bgRgb.split(/\s+/).map(Number);
  expect(channels.reduce((a, b) => a + b, 0) / 3, 'a dark theme is dark').toBeLessThan(60);
  expect(theme.surface).not.toBe('');

  // The chrome — not the editor, which was never the part in doubt. Choosing a
  // light theme used to give a light editor inside a near-black shell, because
  // `init-editor-theme.ts` was setting `--toolbar-*` variables that nothing had
  // read since the palette was renamed.
  for (const region of [theme.sideBar, theme.activityBar, theme.panel]) {
    expect(region).toMatch(/^rgba?\(/);
  }

  expect(theme.themeModules, 'no theme is loaded until one is chosen').toBe(0);
});

test('the side bar remembers its width across a reload', async () => {
  // Persisted in pixels in `vessel:workbench-ui` with `skipHydration`, so the
  // layout survives a reload without the server render and the client render
  // disagreeing about it. Shift+Arrow on the drag handle is the keyboard path;
  // the pointer path is the one this suite still does not cover.
  const handle = page.getByTestId('side-bar-resize');
  await handle.focus();
  const before = Number(await handle.getAttribute('aria-valuenow'));
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('Shift+ArrowRight');
  const after = Number(await page.getByTestId('side-bar-resize').getAttribute('aria-valuenow'));
  expect(after).toBeGreaterThan(before);

  await page.reload();
  await expect(page.getByTestId('editor-area')).toBeVisible({ timeout: 120_000 });
  await expect
    .poll(async () => Number(await page.getByTestId('side-bar-resize').getAttribute('aria-valuenow')))
    .toBe(after);

});
