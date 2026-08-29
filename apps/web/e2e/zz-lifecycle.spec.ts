/**
 * STOP THE CONTAINER, READ WHY THE PREVIEW IS EMPTY, START IT AGAIN.
 *
 * THE `zz-` PREFIX IS LOAD-BEARING. Playwright runs spec files in alphabetical
 * order with one worker, and this file is the only thing in the suite that
 * takes the shared workspace away from everything else — every other spec
 * assumes a running container, and a stop in the middle would make the file
 * after it flaky for a reason that has nothing to do with what it tests. So it
 * sorts last, deliberately, and its `afterAll` does not return until the API
 * says the workspace is ready again.
 *
 * WHY THIS HALF IS WORTH TESTING AT ALL. A preview pane whose only asserted
 * state is "working" is a pane that will show a spinner for ever the first time
 * a container is reaped, and say nothing about why. The reason it prints comes
 * from `GET /sandbox/:id/readiness`, and an unmapped reason is printed VERBATIM
 * rather than replaced by a friendlier lie.
 *
 * THE PANE IS CLOSED BEFORE THE STOP, and that is not tidiness.
 * `createPreviewHealer` in the API takes a Redis lock and resumes a container it
 * finds refusing connections, so an OPEN pane wakes the workspace it is pointed
 * at — which is what made T088's first stop test look broken.
 */

import { expect, test, type Page } from '@playwright/test';

import {
  apiCall,
  closeParty,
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
  // Whatever happened above, the workspace is left running — for the next spec
  // file if the suite is ever reordered, and for the teardown's DELETE, which
  // is the only thing that actually removes a container.
  if (state) await ensureAwake(state);
});

test('stopping the container turns the pane into an interstitial that says why', async () => {
  const stopped = await apiCall<{ stoppedInMs: number }>(
    'POST',
    `/dev/workspaces/${state.workspaceId}/stop`,
    { timeoutMs: 120_000 },
  );
  expect(stopped.status).toBe(200);

  // The API's own view first, so that a pane still showing a frame is a
  // frontend failure and not a race with Docker.
  await expect
    .poll(
      async () => {
        const { body } = await apiCall<{ ready: boolean }>(
          'GET',
          `/sandbox/${state.workspaceId}/readiness`,
          { token: state.owner.accessToken },
        );
        return body?.ready ?? null;
      },
      { timeout: 120_000, intervals: [2_000] },
    )
    .toBe(false);

  await page.getByTestId('activity-preview').click();
  await expect(page.getByTestId('preview-interstitial')).toBeVisible({ timeout: 120_000 });

  // THE REASON, from the API. And the detail grid carries the container's
  // actual state, which is the difference between "starting the preview…" for
  // ever and a page a person can act on.
  await expect(page.getByTestId('preview-reason')).not.toBeEmpty();
  await expect(page.getByTestId('preview-container-status')).not.toHaveText('—');
  await expect(page.getByTestId('preview-retry')).toBeVisible();
  await expect(page.getByTestId('preview-frame')).toHaveCount(0);
});

test('resuming brings the application back into the pane', async () => {
  const resumed = await apiCall<{ wakeMs: number; alreadyRunning: boolean }>(
    'POST',
    `/dev/workspaces/${state.workspaceId}/resume`,
    { timeoutMs: 600_000 },
  );
  expect(resumed.status).toBe(200);
  console.log(
    `[e2e] resume wakeMs=${resumed.body?.wakeMs} already=${resumed.body?.alreadyRunning}`,
  );

  // No reload, no re-navigation: the pane polls, and coming back is something
  // it has to do on its own.
  await expect(page.getByTestId('preview-frame')).toBeVisible({ timeout: 300_000 });
  await expect
    .poll(async () => frameHtml(page), { timeout: 300_000, intervals: [3_000] })
    .toContain('/_next/static');
});
