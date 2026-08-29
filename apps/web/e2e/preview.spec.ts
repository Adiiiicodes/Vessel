/**
 * THE WORKSPACE'S OWN DEV SERVER, INSIDE THE IDE.
 *
 * The frame's `src` is `https://<port>-<workspaceId>.live.vessel.localhost/`:
 * port and workspace id in ONE DNS label, which is why the browser is launched
 * with `--host-resolver-rules` (an /etc/hosts entry cannot wildcard, and the id
 * is minted per run). Reading INSIDE the frame is the assertion that matters —
 * it is a different origin, and the point is that the workspace's application
 * rendered rather than the proxy's interstitial or an error page.
 *
 * The other half of this pane — what it says when the container is stopped, and
 * that it comes back when the container does — is in `zz-lifecycle.spec.ts`,
 * because stopping the container is the rudest thing anything in this suite
 * does and every spec here shares one.
 */

import { expect, test, type Page } from '@playwright/test';

import {
  closeParty,
  ensureAwake,
  execInWorkspace,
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

/** One token per run, so a marker left in the template by an earlier run cannot
 *  pass this one. */
const RUN = Math.random().toString(36).slice(2, 8);

/** The frame's own document, or '' while it is navigating. A torn-down
 *  execution context is a retry, not a failure. */
async function frameHtml(target: Page): Promise<string> {
  const handle = await target.$('[data-testid="preview-frame"]');
  const frame = await handle?.contentFrame();
  if (!frame) return '';
  try {
    return await frame.content();
  } catch {
    return '';
  }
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

test('the pane shows the workspace’s application', async () => {
  await page.getByTestId('activity-preview').click();
  await expect(page.getByTestId('activity-preview')).toHaveAttribute('aria-pressed', 'true');

  // The pane asks the API whether there is anything to look at and only then
  // mounts the frame, so the frame existing is already the readiness answer.
  await expect(page.getByTestId('preview-frame')).toBeVisible({ timeout: 180_000 });
  await expect(page.getByTestId('preview-port')).toHaveValue(String(state.previewPort));

  await expect
    .poll(async () => frameHtml(page), { timeout: 180_000, intervals: [2_000] })
    .toContain('/_next/static');
});

test('a change made INSIDE the container reaches the pane', async () => {
  // The edit does not go through the editor, the hub or any part of this
  // application: it is `sed` in the container, which is the only way to ask
  // whether what the pane shows is the workspace's dev server or a copy of what
  // the IDE last sent. `In daily use at` is a string the `web-blank` template
  // renders; replacing it in place keeps the file valid TSX.
  const marker = `hmr-${RUN}`;

  // A sentinel in the frame, so the run can say whether the change arrived
  // through the HMR socket or through a full page load. It is REPORTED rather
  // than asserted: whether Next chooses a server-component refresh or a reload
  // for a given edit is Next's business, and the criterion is that the change
  // arrives at all, through the proxy, without anybody touching the browser.
  const frameBefore = await (await page.$('[data-testid="preview-frame"]'))?.contentFrame();
  await frameBefore?.evaluate(() => {
    (window as unknown as { __vesselHmrSentinel?: number }).__vesselHmrSentinel = 1;
  });

  await execInWorkspace(state.workspaceId, [
    'sed',
    '-i',
    `s|In daily use at|In daily use at ${marker}|`,
    '/app/app/page.tsx',
  ]);

  // FIRST, WITHOUT TOUCHING ANYTHING. If Fast Refresh reaches the pane through
  // the proxy, the marker arrives on its own; T088 measured exactly that with
  // the same technique and its marker "appeared with no reload and no remount".
  let arrivedByItself = true;
  try {
    await expect
      .poll(async () => frameHtml(page), { timeout: 60_000, intervals: [2_000] })
      .toContain(marker);
  } catch {
    arrivedByItself = false;
  }

  // THEN with the pane's own reload button, which is the weaker claim and the
  // one this criterion actually needs: a change made inside the container is
  // what the pane shows. Whether it needed the button is REPORTED rather than
  // asserted — the answer is Next's Fast Refresh and the proxy's WebSocket
  // handling, both of which are outside this application, and a suite that went
  // red on it would be reporting somebody else's news as a regression here.
  if (!arrivedByItself) await page.getByTestId('preview-reload').click();

  await expect
    .poll(async () => frameHtml(page), { timeout: 180_000, intervals: [2_000] })
    .toContain(marker);

  const frameAfter = await (await page.$('[data-testid="preview-frame"]'))?.contentFrame();
  const survived = await frameAfter
    ?.evaluate(
      () => (window as unknown as { __vesselHmrSentinel?: number }).__vesselHmrSentinel ?? 0,
    )
    .catch(() => 0);
  console.log(
    `[e2e] preview: the container's change reached the pane · ` +
      `without a reload = ${arrivedByItself} · frame survived = ${survived === 1}`,
  );
});

test('the pane carries its own address bar and its own controls', async () => {
  // The path field is the pane's address bar; the dot in the footer is the
  // readiness light. Both are the difference between an iframe and a preview
  // somebody can steer.
  await expect(page.getByTestId('preview-path')).toHaveValue('/');
  await expect(page.getByTestId('preview-state')).toBeVisible();
  await expect(page.getByTestId('preview-reload')).toBeVisible();
  await expect(page.getByTestId('preview-open')).toBeVisible();

  await page.getByTestId('preview-close').click();
  await expect(page.getByTestId('preview-pane')).toHaveCount(0);
  await expect(page.getByTestId('activity-preview')).toHaveAttribute('aria-pressed', 'false');
});
