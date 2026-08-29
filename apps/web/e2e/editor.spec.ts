/**
 * ONE FILE, END TO END: created from the explorer, typed into, saved, and then
 * read back OFF THE CONTAINER'S DISK.
 *
 * The last step is the only one that is not a statement about the browser.
 * `file:written` carries a size and a revision, so asserting on it is asserting
 * that the application believes its own write; `docker exec -u vessel <cid> cat
 * /app/<path>` is the workspace's filesystem answering for itself. The suite
 * runs on the host that owns the Docker socket, which is what makes that
 * available — see `workspaceContainerId` in `support.ts` for why this one
 * back-door is allowed and nothing else is.
 *
 * WHAT "SAVED" MEANS HERE, PRECISELY. Since T081b the hub keeps an
 * authoritative buffer per open file and flushes it into the container on a
 * 750 ms debounce, so a keystroke reaches the disk in about 1.7 seconds WITHOUT
 * anybody pressing anything. That makes "the bytes are on the disk" necessary
 * evidence and not sufficient evidence: the save is proved by exactly one
 * `file:write` frame leaving this browser and by `file:written` coming back and
 * clearing the dirty marker. The disk read then confirms the two agree.
 */

import { expect, test, type Page } from '@playwright/test';

import {
  catInWorkspace,
  clickIntoEditor,
  closeParty,
  ensureAwake,
  editorPaths,
  modelText,
  framesOf,
  openParty,
  openWorkspace,
  readState,
  treeRows,
  waitForTree,
  type Party,
} from './support';
import type { E2eState } from './state';

test.describe.configure({ mode: 'serial' });

let state: E2eState;
let party: Party;
let page: Page;

/** One token per run, so a stale screen or a leftover file cannot pass. */
const RUN = Math.random().toString(36).slice(2, 8);
const NEW_FILE = `e2e-editor-${RUN}.ts`;
const MARKER = `// editor-${RUN}`;

/** The path the tree actually gave the new file — the explorer decides the
 *  parent, and asserting on a path this spec assumed would be asserting on
 *  this spec. */
let createdPath = '';

test.beforeAll(async ({ browser }) => {
  state = readState();
  await ensureAwake(state);
  party = await openParty(browser, state.owner);
  page = party.page;
  await openWorkspace(page, state.workspaceId);
  await waitForTree(page);
});

test.afterAll(async () => {
  await closeParty(party, 'owner');
});

test('the explorer creates a file and the container grows it', async () => {
  await page.getByTestId('tree-new-file').click();
  const draft = page.getByTestId('tree-create-input');
  await expect(draft).toBeVisible();
  await draft.fill(NEW_FILE);
  await page.keyboard.press('Enter');

  // The tree is PATCHED, not refetched — T089 replaced three handlers that each
  // re-emitted `file:tree` (a full `docker exec` filesystem walk per event per
  // connected browser) and then called `setTree` wholesale, which snapped every
  // expanded folder shut. So this row arrives from a `file:created` broadcast.
  await expect
    .poll(async () => (await treeRows(page)).map((row) => row.path).find((p) => p.endsWith(NEW_FILE)), {
      timeout: 60_000,
    })
    .toBeTruthy();

  createdPath =
    (await treeRows(page)).map((row) => row.path).find((p) => p.endsWith(NEW_FILE)) ?? '';
  expect(createdPath).not.toBe('');

  // It exists on the container's disk, empty, before anything is typed into it.
  await expect
    .poll(async () => catInWorkspace(state.workspaceId, createdPath).then(() => 'readable').catch((err: Error) => err.message), {
      timeout: 60_000,
    })
    .toBe('readable');
});

test('opening it gives a tab, a model and a real language in the status bar', async () => {
  await page.getByTestId(`tree-row-${createdPath}`).click();

  await expect(page.getByTestId(`tab-${createdPath}`)).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.monaco-editor').first()).toBeVisible();
  await expect(page.getByTestId('status-file')).toContainText(NEW_FILE);
  // One model per file, keyed `file:///app/<path>`, which is also what makes
  // Monaco's TypeScript worker resolve imports the way the container would.
  await expect(page.getByTestId('status-language')).toContainText('typescript');
});

test('Ctrl+S writes the buffer, once, and the bytes reach the container', async () => {
  await clickIntoEditor(page, createdPath);
  await page.keyboard.press('Control+Home');
  await page.keyboard.type(MARKER);

  // The model has it. `.view-lines` holds only the rows scrolled into view, so
  // the model is what "the editor contains this" means.
  await expect
    .poll(async () => modelText(page, createdPath), { timeout: 30_000 })
    .toContain(MARKER);

  // The tab says there is unsaved work. `dirty` is DERIVED — the model's text
  // against the last text the server confirmed — rather than a latched flag, so
  // it cannot get stuck on.
  await expect(page.getByTestId(`tab-dirty-${createdPath}`)).toBeVisible();

  const writesBefore = framesOf(party, 'file:write');
  await page.keyboard.press('Control+s');

  // EXACTLY ONE. Two handlers used to answer this chord — Monaco's action and
  // the toolbar's own window listener — so every save both wrote the file and
  // dropped a copy into the downloads folder. `scope: 'editor'` on `file.save`
  // is what keeps the window listener out of the way while the editor has
  // focus, and this is the number that says so.
  await expect.poll(() => framesOf(party, 'file:write') - writesBefore, { timeout: 30_000 }).toBe(1);
  expect(party.downloads, 'a save is not a download').toEqual([]);

  // `file:written` came back and the dirty marker cleared.
  await expect(page.getByTestId(`tab-dirty-${createdPath}`)).toHaveCount(0, { timeout: 60_000 });

  // And the workspace's own filesystem agrees.
  await expect
    .poll(async () => catInWorkspace(state.workspaceId, createdPath), { timeout: 60_000, intervals: [1_000] })
    .toContain(MARKER);
});

test('a second file gets its own tab, and its own cursor', async () => {
  await page.getByTestId('tree-row-package.json').click();
  await expect(page.getByTestId('tab-package.json')).toBeVisible({ timeout: 60_000 });

  // Both tabs, in open order, in one strip.
  await expect(page.getByTestId(`tab-${createdPath}`)).toBeVisible();
  await expect(page.getByTestId('status-language')).toContainText('json');

  // Switching back restores the OTHER file's view state — the reason each file
  // gets its own `ITextModel` rather than one model that is `setValue`d.
  await page.getByTestId(`tab-${createdPath}`).click();
  await expect(page.getByTestId('status-file')).toContainText(NEW_FILE);
  await expect
    .poll(async () => editorPaths(page), { timeout: 30_000 })
    .toContain(createdPath);
  await expect
    .poll(async () => modelText(page, createdPath), { timeout: 30_000 })
    .toContain(MARKER);
});

test('splitting gives two groups over the same models', async () => {
  await page.getByTestId('editor-split-left').click();

  await expect(page.getByTestId('editor-group-left')).toBeVisible();
  await expect(page.getByTestId('editor-group-right')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testid="editor-tabs"]')).toHaveCount(2);

  // TWO EDITORS, ONE MODEL SET. A file open in both groups is one buffer with
  // two views of it — which is also why `primaryGroupFor` exists: without it a
  // keystroke fired `onDidChangeModelContent` twice and sent the hub two
  // `file:change` frames for one character.
  const counts = await page.evaluate(() => {
    const monaco = (
      window as unknown as {
        monaco?: {
          editor: { getEditors(): unknown[]; getModels(): Array<{ uri: { toString(): string } }> };
        };
      }
    ).monaco;
    return {
      editors: monaco?.editor.getEditors().length ?? 0,
      models: (monaco?.editor.getModels() ?? []).map((m) => m.uri.toString()),
    };
  });
  expect(counts.editors).toBe(2);
  // No orphan: `@monaco-editor/react` creates an `inmemory://model/1` of its
  // own unless the editor is handed a model that already exists.
  expect(counts.models.every((uri) => uri.startsWith('file:///app/'))).toBe(true);
});
