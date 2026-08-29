/**
 * PROJECT-WIDE SEARCH: ripgrep, in the container, over the real tree.
 *
 * The query is a literal the `web-blank` template genuinely contains in a dozen
 * files. That is deliberate rather than convenient: writing three files with a
 * unique marker and then searching for it would prove the suite can write three
 * files. Searching for something the template already has proves the hub walked
 * a filesystem this spec did not arrange.
 *
 * THE COLUMN IS A CHARACTER OFFSET, NOT A BYTE OFFSET. ripgrep counts bytes and
 * Monaco counts characters, and they agree for exactly as long as every file is
 * ASCII; the defect that hid in that gap presented as "click a match, land
 * three characters early" and was reported as a search bug rather than an
 * encoding one. `TestColumnIsCharactersNotBytes` pins it in Go; the assertion
 * here is the user-visible end of the same claim — the line you clicked is the
 * line the caret is on.
 */

import { expect, test, type Page } from '@playwright/test';

import {
  closeParty,
  editorPositionFor,
  ensureAwake,
  openParty,
  openWorkspace,
  readState,
  type Party,
} from './support';
import type { E2eState } from './state';

test.describe.configure({ mode: 'serial' });

let state: E2eState;
let party: Party;
let page: Page;

/** Present in a dozen files of `web-blank`, measured in T091. */
const QUERY = 'export default';

interface Match {
  testid: string;
  path: string;
  line: number;
  column: number;
}

/** Every match row on the page, parsed out of its own test id
 *  (`search-match-<path>:<line>:<column>`). Read from the right: a path may
 *  contain almost anything, a line and a column may not. */
async function matches(target: Page): Promise<Match[]> {
  const ids = await target.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid^="search-match-"]')).map(
      (el) => el.getAttribute('data-testid') ?? '',
    ),
  );
  return ids.map((testid) => {
    const body = testid.replace(/^search-match-/, '');
    const parts = body.split(':');
    const column = Number(parts.pop());
    const line = Number(parts.pop());
    return { testid, path: parts.join(':'), line, column };
  });
}

test.beforeAll(async ({ browser }) => {
  state = readState();
  await ensureAwake(state);
  party = await openParty(browser, state.owner);
  page = party.page;
  await openWorkspace(page, state.workspaceId);
});

test.afterAll(async () => {
  await closeParty(party, 'owner');
});

test('a query reaches ripgrep in the container and comes back grouped by file', async () => {
  await page.getByTestId('activity-search').click();
  await expect(page.getByTestId('search-view')).toBeVisible();

  await page.getByTestId('search-input').fill(QUERY);

  // Grouped by FILE, because the question a search answers is "which files"
  // before it is "which lines". Three groups is the floor asserted; the
  // template had twelve when T091 measured it, and asserting twelve would make
  // this a test of the template.
  await expect
    .poll(async () => page.locator('[data-testid^="search-group-"]').count(), { timeout: 90_000 })
    .toBeGreaterThanOrEqual(3);

  const found = await matches(page);
  expect(found.length).toBeGreaterThanOrEqual(3);
  expect(new Set(found.map((m) => m.path)).size).toBeGreaterThanOrEqual(3);

  // Every match carries a real line number — 1-based, never 0 — and every row
  // shows it.
  for (const match of found) {
    expect(match.line, `${match.path} has a line number`).toBeGreaterThan(0);
    expect(match.column).toBeGreaterThan(0);
  }
  await expect(page.getByTestId(found[0].testid)).toContainText(String(found[0].line));

  // The summary reports the SERVER's duration; a number timed in the browser
  // would also be timing the debounce.
  await expect(page.getByTestId('search-status')).toContainText(/\d/);
});

test('clicking a match opens that file at that line', async () => {
  const found = await matches(page);
  // Not the first row on the page: a match on line 1 would pass this assertion
  // against an editor that had done nothing at all.
  const target = found.find((m) => m.line > 1) ?? found[0];

  await page.getByTestId(target.testid).click();

  await expect(page.getByTestId(`tab-${target.path}`)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('status-file')).toContainText(target.path.split('/').pop() ?? '');

  // The caret, from the editor. Revealing has to wait for the model to be long
  // enough to hold the line — a file arriving from the container is empty for a
  // moment, and revealing immediately scrolls an empty buffer to line 1 — so
  // this polls rather than reads once.
  await expect
    .poll(async () => (await editorPositionFor(page, target.path)).lineNumber, {
      timeout: 60_000,
    })
    .toBe(target.line);
  await expect(page.getByTestId('status-cursor')).toContainText(`Ln ${target.line}`);
});

test('a query with no matches says so rather than showing the last answer', async () => {
  const nonsense = `zzz-no-such-string-${Math.random().toString(36).slice(2, 10)}`;
  await page.getByTestId('search-input').fill(nonsense);

  // The stale-reply rule: there are no ack callbacks on this socket, so two
  // searches can be in flight with the shorter one slower. `file:search:results`
  // echoes the query back and `use-search` drops any reply that is not for the
  // query still pending — without that, typing this string would leave the
  // previous answer on screen and look like a working search.
  await expect
    .poll(async () => page.locator('[data-testid^="search-match-"]').count(), { timeout: 90_000 })
    .toBe(0);
  await expect(page.getByTestId('search-error')).toHaveCount(0);
});
