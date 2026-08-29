/**
 * THE COMMAND PALETTE, AND THE ONE THING THAT MAKES A KEYBINDING SYSTEM TRUE:
 * no chord means two things.
 *
 * The registry is read OFF THE PALETTE rather than out of the source, because a
 * command that is registered and not offered is not registered as far as a user
 * is concerned. Each command is then asserted on its EFFECT — a terminal
 * appears, a group appears, a pane appears, a dirty dot clears — never on its
 * label, which would pass just as happily against a handler that did nothing.
 *
 * WHY THE COLLISION CHECK IS HERE AND NOT IN A UNIT TEST. It could be a unit
 * test over `buildDefaultCommands`, and that would be cheaper. It would also
 * only cover the commands that file builds: `registerCommand` is a public API
 * and the toolbar and the settings button both call it at mount time, so the
 * set that actually exists is only knowable in a running workbench. That is
 * where it is checked.
 *
 * CTRL+S IS THE LAST TEST AND THE MOST IMPORTANT ONE. Two dispatchers know that
 * chord — Monaco's own action and the window listener — and before T085 both
 * ran: every save wrote the file AND dropped a copy into the downloads folder.
 * `scope: 'editor'` is the rule that keeps exactly one of them live. One
 * `file:write` frame and an empty downloads list is that rule, stated as a
 * number.
 */

import { expect, test, type Page } from '@playwright/test';

import {
  clickIntoEditor,
  closeParty,
  ensureAwake,
  framesOf,
  openParty,
  openWorkspace,
  readState,
  terminalIds,
  treeRows,
  waitForTree,
  type Party,
} from './support';
import type { E2eState } from './state';

test.describe.configure({ mode: 'serial' });

let state: E2eState;
let party: Party;
let page: Page;

const RUN = Math.random().toString(36).slice(2, 8);
/** Markdown, at the root: nothing in the workspace's dev server imports it, so
 *  saving it cannot restart the thing `preview.spec.ts` is about to look at. */
const SCRATCH = `e2e-palette-${RUN}.md`;
let scratchPath = '';

/** The ids the default table is built from. Not the whole registry — the
 *  toolbar and the settings button register two more at mount — so this is an
 *  "at least these" assertion, which is the one that stays true as the
 *  application grows. */
const EXPECTED_IDS = [
  'workbench.showCommands',
  'file.save',
  // `file.saveAll` is deliberately NOT here. Its enablement is "is anything
  // unsaved", so whether it is offered depends on when the palette was opened
  // relative to the last edit — which makes it a fact about this file's timing
  // rather than about the registry. It is asserted in its own test below,
  // immediately after an edit, where the answer is arranged rather than hoped
  // for.
  'editor.close',
  'editor.closeAll',
  'editor.split',
  'view.toggleSideBar',
  'view.togglePanel',
  'view.togglePreview',
  'view.showExplorer',
  'view.showTerminal',
  'view.showOutput',
  'view.showProblems',
  'terminal.new',
  'workspace.refreshExplorer',
];

async function openPalette(): Promise<void> {
  await page.keyboard.press('Control+Shift+P');
  await expect(page.getByTestId('command-palette')).toBeVisible();
}

async function runCommand(id: string): Promise<void> {
  await openPalette();
  await page.locator(`[data-command-id="${id}"]`).click();
  await expect(page.getByTestId('command-palette')).toHaveCount(0);
}

/** Every command the palette is offering, with the chord it advertises. */
async function offered(): Promise<Array<{ id: string; chord: string }>> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-command-id]')).map((el) => ({
      id: el.getAttribute('data-command-id') ?? '',
      chord: el.querySelector('kbd')?.textContent?.trim() ?? '',
    })),
  );
}

async function typeIntoEditor(text: string): Promise<void> {
  await clickIntoEditor(page, scratchPath);
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

test.beforeAll(async ({ browser }) => {
  state = readState();
  await ensureAwake(state);
  party = await openParty(browser, state.owner);
  page = party.page;
  await openWorkspace(page, state.workspaceId);
  await waitForTree(page);

  // A file of this spec's own, so `file.saveAll` has something to save and
  // nothing else in the suite is reading what it writes.
  await page.getByTestId('tree-new-file').click();
  await page.getByTestId('tree-create-input').fill(SCRATCH);
  await page.keyboard.press('Enter');
  await expect
    .poll(async () => (await treeRows(page)).map((r) => r.path).find((p) => p.endsWith(SCRATCH)), {
      timeout: 60_000,
    })
    .toBeTruthy();
  scratchPath = (await treeRows(page)).map((r) => r.path).find((p) => p.endsWith(SCRATCH)) ?? '';

  await page.getByTestId(`tree-row-${scratchPath}`).click();
  await expect(page.getByTestId(`tab-${scratchPath}`)).toBeVisible({ timeout: 60_000 });

  // Dirty from the start, on purpose. The palette snapshots `getEnabledCommands()`
  // at the moment it opens — a list that reshuffled under the cursor while the
  // user typed would be unusable — and `file.saveAll` is enabled only while
  // something is unsaved. Without an unsaved file the first test below would read
  // a correctly withheld command as a missing one.
  await typeIntoEditor(`palette ${RUN}`);
  await expect(page.getByTestId(`tab-dirty-${scratchPath}`).first()).toBeVisible();
});

test.afterAll(async () => {
  await closeParty(party, 'owner');
});

test('the palette offers the registry, and no two commands claim the same chord', async () => {
  await openPalette();

  const commands = await offered();
  const ids = commands.map((c) => c.id);
  for (const id of EXPECTED_IDS) {
    expect(ids, `${id} is offered`).toContain(id);
  }
  expect(new Set(ids).size, 'no command is offered twice').toBe(ids.length);

  // THE COLLISION CHECK. `formatChord` joins a command's alternates with " / "
  // — `editor.close` advertises both Ctrl+W and Alt+W — so the unit of
  // uniqueness is one chord, not one label.
  const owner = new Map<string, string>();
  for (const command of commands) {
    if (!command.chord) continue;
    for (const chord of command.chord.split('/').map((c) => c.trim()).filter(Boolean)) {
      const existing = owner.get(chord);
      expect(existing ?? command.id, `${chord} is claimed by ${existing} and ${command.id}`).toBe(
        command.id,
      );
      owner.set(chord, command.id);
    }
  }
  expect(owner.size, 'some commands are actually bound').toBeGreaterThanOrEqual(8);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('command-palette')).toHaveCount(0);
});

test('Create New Terminal opens one', async () => {
  const before = await terminalIds(page);
  await runCommand('terminal.new');

  await expect
    .poll(async () => (await terminalIds(page)).length, { timeout: 60_000 })
    .toBe(before.length + 1);
  await expect(page.getByTestId('panel-tab-terminal')).toHaveAttribute('aria-selected', 'true');
});

test('Toggle Preview opens the pane and closes it again', async () => {
  await runCommand('view.togglePreview');
  await expect(page.getByTestId('preview-pane')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('activity-preview')).toHaveAttribute('aria-pressed', 'true');

  await runCommand('view.togglePreview');
  await expect(page.getByTestId('preview-pane')).toHaveCount(0);
});

test('Save All writes the dirty file, once', async () => {
  await typeIntoEditor(`palette save-all ${RUN}`);
  await expect(page.getByTestId(`tab-dirty-${scratchPath}`).first()).toBeVisible();

  // OFFERED, because something is unsaved — the other half of `enablement`,
  // asserted at the one moment the state it reads is known.
  await openPalette();
  expect((await offered()).map((command) => command.id)).toContain('file.saveAll');
  const before = framesOf(party, 'file:write');
  await page.locator('[data-command-id="file.saveAll"]').click();
  await expect(page.getByTestId('command-palette')).toHaveCount(0);

  await expect.poll(() => framesOf(party, 'file:write') - before, { timeout: 30_000 }).toBe(1);
  await expect(page.getByTestId(`tab-dirty-${scratchPath}`)).toHaveCount(0, { timeout: 60_000 });

  // ENABLEMENT, from the other side. With nothing unsaved, Save All is not
  // offered at all — which is the half of `enablement` that a list of ids can
  // never show, and the reason the palette takes its snapshot on open.
  await openPalette();
  expect((await offered()).map((command) => command.id)).not.toContain('file.saveAll');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('command-palette')).toHaveCount(0);
});

test('Ctrl+S in the editor sends ONE write and nothing to the downloads folder', async () => {
  await typeIntoEditor(` ctrl-s ${RUN}`);
  await expect(page.getByTestId(`tab-dirty-${scratchPath}`).first()).toBeVisible();

  const before = framesOf(party, 'file:write');
  await page.keyboard.press('Control+s');

  await expect.poll(() => framesOf(party, 'file:write') - before, { timeout: 30_000 }).toBe(1);
  await expect(page.getByTestId(`tab-dirty-${scratchPath}`)).toHaveCount(0, { timeout: 60_000 });
  expect(party.downloads, 'Ctrl+S is not Save Page As').toEqual([]);
});

test('Split Editor gives a second group', async () => {
  await runCommand('editor.split');

  await expect(page.getByTestId('editor-group-right')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-testid="editor-tabs"]')).toHaveCount(2);
});
