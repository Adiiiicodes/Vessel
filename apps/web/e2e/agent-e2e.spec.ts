/**
 * M5's exit criterion, as one run of the product: a brief becomes a workspace,
 * an agent builds it, the preview shows it, a person edits it by hand, the
 * agent changes it again, and the preview shows THAT.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * NOTHING HERE IS STUBBED, AND THAT IS THE POINT.
 *
 * `e2e/agent.spec.ts` — the other agent spec — installs a `fetch` shim and
 * narrates four scripted turns, because when T102–T104 built the panel there
 * were no routes behind it. It proves the PANEL is right about a stream it is
 * handed. It cannot prove there is anything on the other end. `.agent/memory.md`
 * records that debt against this task by name: "Delete the fake when a real
 * driver can answer, and see T111."
 *
 * This file is the real driver. Every byte in it comes from the deployment: a
 * real registration, a real sign-in through the login form, a real
 * `POST /workspaces` that answers 202 and provisions in the background, a real
 * container, a real model spending real money, a real dev server behind the
 * preview lane, and — for the two questions a browser cannot answer honestly —
 * a `docker exec` into the workspace's own filesystem.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY IT IS NOT PART OF `pnpm test:e2e`
 *
 * IT SPENDS MONEY. A first run on a small brief costs roughly $0.10–$0.90 of
 * model time and takes between ten and forty-five minutes (T106 measured 43 m
 * 46 s and $0.89 for a larger one). A suite that costs a dollar every time
 * somebody types `pnpm test` is a suite that gets deleted, so this one is
 * behind its own script and its own config, and it refuses to run at all
 * unless `VESSEL_E2E_AGENT=1` is set — which `test:e2e:agent` does and nothing
 * else does. The guard is belt AND braces: the dedicated config narrows
 * `testMatch` to this file, and the skip below stops it even if the default
 * config collects it.
 *
 * IN CI it belongs on a schedule and a budget, not on a pull request: a nightly
 * job with `VESSEL_E2E_AGENT=1`, a concurrency group of one (it boots a
 * container and the build host has room for one), and a failure that pages
 * rather than blocks a merge. A PR gate that can be made red by a model having
 * a slow afternoon is a gate people learn to re-run.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE BRIEF IS CHOSEN, NOT ARBITRARY
 *
 * `routeBrief` in `services/workspace/template-catalog.ts` routes on words:
 * mobile words → `mobile-expo`, motion words (3d, shader, parallax, …) →
 * `web-experience`, data words (save, store, login, blog, search by, …) →
 * `web-crud-db`, and everything else falls through to `web-blank`. Those are
 * not equally priced: `web-experience` boots in 735 s against `web-blank`'s 143
 * and then asks a model for a scene. So the brief below is written to contain
 * none of those words, and `target: web` is chosen explicitly, which
 * short-circuits the mobile arm before it is even consulted. If this test ever
 * starts taking half an hour to boot, read the template it routed to first.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ONE ORDERING FACT THAT LOOKS LIKE A WORKAROUND AND IS NOT
 *
 * The agent panel adopts an in-flight run in `selectThread`, which
 * `refreshThreads` calls ONLY when nothing is selected yet — i.e. once, on the
 * panel's first mount for a workspace. A brief's first run starts at the END of
 * provisioning, minutes after the browser lands on `/project/<id>`. So a panel
 * opened DURING the wait has already selected the thread, and the run that
 * starts afterwards is never attached to. This spec therefore waits for
 * `GET /threads/:id` to report a live run before it opens the panel for the
 * first time, and falls back to a reload — which is a fresh mount — if the run
 * still does not appear. Both paths are recorded in the output. The hazard
 * itself is a real one for a real user and is written up in `.agent/logs.md`;
 * fixing it is in `stores/agent.ts`, which is not this task's tree.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { expect, test, type Page } from '@playwright/test';

import { type E2eUser } from './state';
import {
  apiCall,
  catInWorkspace,
  closeParty,
  execInWorkspace,
  framesOf,
  freshToken,
  modelText,
  openFileByPath,
  openParty,
  previewSnapshot,
  type Party,
} from './support';

const exec = promisify(execFile);

/** The one switch that makes this run. `test:e2e:agent` sets it; nothing else does. */
const ENABLED = process.env.VESSEL_E2E_AGENT === '1';

const PASSWORD = 'T111-agent-e2e!2345';
const STAMP = Date.now();

/** See the header: every word here is chosen to fall through to `web-blank`. */
const BRIEF =
  'A one-page personal site for a woodworker named Ada with a short intro and a contact email.';

/** The name that has to reach the rendered page for the brief to have been read. */
const SUBJECT = 'Ada';

/**
 * The address the SECOND turn is asked to put on the page — STAMPED, and the
 * stamp is not decoration.
 *
 * The first version of this test asked for `ada@example.com`, and the second
 * turn answered "the email is already `ada@example.com` … nothing needs to be
 * changed", correctly, having written exactly that address in the first run.
 * Asking a model to produce a placeholder for a woman called Ada and then
 * asserting that a later turn CHANGES it to the placeholder it would obviously
 * pick is a test that measures the model's taste. A per-run stamp cannot be
 * guessed, so the assertion is about the turn rather than about the coincidence
 * — and the file is checked for it before the turn is sent, so a collision
 * would fail loudly instead of passing vacuously.
 */
const NEW_EMAIL = `ada.${STAMP}@example.com`;

/** The line a HUMAN types into the file, which the agent is told to leave alone. */
const MARKER = `VESSEL-E2E-MARKER-${STAMP}`;
const MARKER_LINE = `// ${MARKER}`;

// ─── what the tests hand each other ──────────────────────────────────────────

interface RunView {
  id: string;
  status: string;
  terminationReason: string | null;
  intent: string | null;
  costUsd: string | null;
  creditsCharged: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

let user: E2eUser;
let party: Party;
let page: Page;
let workspaceId = '';
let threadId = '';
let firstRunId = '';
let secondRunId = '';
/** The file the human edits and the agent is then asked to change. */
let targetPath = '';

/** Everything worth printing at the end, filled in as the run goes. */
const record: Record<string, unknown> = {};
/** Every ask the agent made and how this test answered it. */
const asksAnswered: string[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `console.log` with a prefix, so the interesting lines are findable in a
 *  ninety-minute transcript. */
function note(message: string): void {
  console.log(`[T111] ${message}`);
}

// ─── HTTP that survives an hour-long test ────────────────────────────────────

/**
 * An access token lives an hour and this test can run for longer than one, so
 * every call re-logs-in on a 401 rather than failing. A suite that dies at
 * minute 61 with `401` reports an authorization defect that is not there, which
 * is the most expensive kind of false alarm on a test this slow.
 */
async function api<T>(
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const first = await apiCall<T>(method, route, {
    token: user.accessToken,
    ...(body === undefined ? {} : { body }),
  });
  if (first.status !== 401) return first;
  user = { ...user, accessToken: await freshToken(user) };
  return apiCall<T>(method, route, {
    token: user.accessToken,
    ...(body === undefined ? {} : { body }),
  });
}

async function readRun(runId: string): Promise<RunView | null> {
  const { status, body } = await api<{ run: RunView }>('GET', `/runs/${runId}`);
  return status === 200 ? body.run : null;
}

const TERMINAL = new Set([
  'succeeded',
  'succeeded_with_warnings',
  'failed',
  'cancelled',
]);

// ─── answering the agent while it works ──────────────────────────────────────

/**
 * Answer any ask that is on the screen, and say what was answered.
 *
 * T098 restored opencode's default rules, so a plain `edit` inside `/app` does
 * NOT ask — `edit: allow`, `bash: allow`. An ask appears for an external
 * directory or a dotenv read, which a turn may or may not attempt. Both
 * outcomes are legitimate, so this reports rather than requires: the test
 * asserts on what `asksAnswered` ends up holding, whichever way it goes.
 *
 * A pending ask blocks the turn — that is the whole point of `permissionMode:
 * 'user'` — so this has to run on the same clock as the wait, not after it.
 */
async function answerAsks(target: Page): Promise<void> {
  const permission = target
    .locator('[data-testid="agent-permission"][data-state="pending"]')
    .first();
  if (await permission.count()) {
    const action = (await permission.getAttribute('data-action')) ?? '?';
    const subject =
      (await permission.getByTestId('agent-permission-subject').textContent().catch(() => null))
        ?.trim() ?? '';
    const scoped = permission.getByTestId('agent-permission-once');
    const button = (await scoped.count())
      ? scoped
      : target.getByTestId('agent-permission-once').first();
    await button.click();
    const line = `permission ${action} — ${subject.slice(0, 80)} → Once`;
    asksAnswered.push(line);
    note(`ANSWERED ${line}`);
    return;
  }

  const question = target
    .locator('[data-testid="agent-question"][data-state="pending"]')
    .first();
  if (await question.count()) {
    // Pick the recommended option where the agent marked one, otherwise the
    // first — and fill any free-text box with the brief's own subject, so an
    // answer is never a blank that stalls the turn a second time.
    const items = question.getByTestId('agent-question-item');
    for (let index = 0; index < (await items.count()); index += 1) {
      const item = items.nth(index);
      const recommended = item.locator(
        '[data-testid="agent-question-option"][data-recommended="true"]',
      );
      const options = item.getByTestId('agent-question-option');
      if (await recommended.count()) await recommended.first().click();
      else if (await options.count()) await options.first().click();
      const free = item.getByTestId('agent-question-text');
      if (await free.count()) await free.first().fill(SUBJECT);
    }
    const submit = question.getByTestId('agent-question-submit');
    if (await submit.count()) await submit.first().click();
    asksAnswered.push('question → recommended/first option');
    note('ANSWERED question → recommended/first option');
  }
}

/**
 * Wait out a run, answering asks as they arrive.
 *
 * BOTH SIDES ARE WATCHED, ON PURPOSE. `GET /runs/:id` is the authority — it is
 * the row the platform will bill from — and the DOM is what the user has. A
 * test that only polled the API would pass while the panel showed a spinner
 * forever; one that only watched the DOM would hang on a dropped stream and
 * blame the engine. The API decides when this returns; the panel is asserted on
 * afterwards, separately, so a disagreement between them reads as the
 * disagreement it is.
 */
async function settleRun(
  target: Page,
  runId: string,
  { timeoutMs, label }: { timeoutMs: number; label: string },
): Promise<RunView> {
  const started = Date.now();
  let lastStatus = '';
  for (;;) {
    await answerAsks(target);

    const run = await readRun(runId);
    if (run) {
      if (run.status !== lastStatus) {
        lastStatus = run.status;
        note(`${label} run ${runId} → ${run.status} (${Math.round((Date.now() - started) / 1000)}s)`);
      }
      if (TERMINAL.has(run.status)) return run;
    }

    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `${label} run ${runId} did not finish in ${Math.round(timeoutMs / 60_000)} min ` +
          `(last status ${lastStatus || 'unknown'})`,
      );
    }
    await sleep(5_000);
  }
}

// ─── the panel ───────────────────────────────────────────────────────────────

/** The activity-bar button is a toggle, so it is pressed only when the view is
 *  not already showing. Copied in spirit from `agent.spec.ts`; kept local
 *  because that file's copy lives inside its stubbed world. */
async function openAgentView(target: Page): Promise<void> {
  await expect(async () => {
    const button = target.getByTestId('activity-agent');
    if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
    await expect(target.getByTestId('agent-view')).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 120_000, intervals: [1_000] });
}

/** The run block the panel is currently showing, newest last. */
function lastRun(target: Page) {
  return target.locator('[data-testid="agent-run"]').last();
}

async function frameCount(target: Page): Promise<number> {
  const value = await lastRun(target).getAttribute('data-frames').catch(() => null);
  return Number(value ?? '0');
}

// ─── the preview ─────────────────────────────────────────────────────────────

/** What the preview LANE answers for a workspace it has not been told about. */
const LANE_NOT_READY = /"error"\s*:\s*"Preview not available"/;

/**
 * Wait for the preview to be showing something, pressing Reload when the lane
 * says it has never heard of this workspace.
 *
 * WHY THE RELOAD IS HERE, AND WHY IT IS COUNTED RATHER THAN HIDDEN.
 *
 * `use-preview.ts` polls the status and readiness routes, and `preview-pane`
 * mounts the iframe the moment they say ready. The preview LANE is registered
 * separately, and on this deployment it can be a few seconds behind: the frame
 * then loads `{"error":"Preview not available","reason":"not_registered"}` and
 * — because a cross-origin frame's body is not readable from the page — the
 * pane has no way to know the difference between that and the application. So
 * it sits there. One run of this test watched that JSON for eight minutes with
 * a perfectly healthy dev server behind it.
 *
 * The pane HAS the controls a person would use (`preview-reload`,
 * `preview-retry`); what it does not have is a reason to press them. Pressing
 * Reload here is exactly what the user does, and the count comes back so the
 * log can say how many times it was needed instead of a green tick hiding it.
 * The fix belongs in `preview-pane.tsx` — re-check readiness after a mount and
 * bump `reloadKey` — and is written up rather than made here.
 */
async function waitForPreviewText(
  target: Page,
  needle: string,
  { timeoutMs, label }: { timeoutMs: number; label: string },
): Promise<{ snapshot: Awaited<ReturnType<typeof previewSnapshot>>; reloads: number }> {
  const started = Date.now();
  let reloads = 0;
  let lastReloadAt = 0;
  let last = '';

  for (;;) {
    const snapshot = await previewSnapshot(target);
    if (snapshot.text.includes(needle)) return { snapshot, reloads };
    last = snapshot.text || snapshot.html;

    const notRegistered =
      LANE_NOT_READY.test(snapshot.html) || LANE_NOT_READY.test(snapshot.text);
    if (notRegistered && Date.now() - lastReloadAt > 15_000) {
      const reload = target.getByTestId('preview-reload');
      if (await reload.count()) {
        await reload.click();
        reloads += 1;
        lastReloadAt = Date.now();
        note(`${label}: the lane answered "not_registered" — pressing Reload (${reloads})`);
      }
    }

    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `${label}: the preview never showed "${needle}" in ` +
          `${Math.round(timeoutMs / 1000)}s after ${reloads} reloads — last: ${last.slice(0, 300)}`,
      );
    }
    await sleep(3_000);
  }
}

// ─── the workspace's own answers ─────────────────────────────────────────────

/** Read-only psql on the build host. There is no `postgres` role in this
 *  deployment; `-U vessel -d vessel` is the only pair that connects. Used for
 *  the two facts no route publishes: `runs.summary`, and the ledger rows behind
 *  a credit total. */
async function psql(sql: string): Promise<string> {
  const { stdout } = await exec(
    'docker',
    ['exec', 'vessel-postgres-1', 'psql', '-U', 'vessel', '-d', 'vessel', '-At', '-c', sql],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  return stdout.trim();
}

// ─────────────────────────────────────────────────────────────────────────────

const describeAgentE2e = ENABLED ? test.describe : test.describe.skip;

describeAgentE2e('a brief becomes a working application', () => {
  // SERIAL, and not merely single-worker. Every test here is a step of one
  // story — there is no meaning to "the preview renders" once "the run
  // finished" has failed — and serial mode is what stops five more assertions
  // spending twenty minutes proving the same thing.
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ browser }) => {
    const email = `t111-${STAMP}@vessel.test`;
    const created = await apiCall<{ user: { id: string; handle: string; name: string } }>(
      'POST',
      '/auth/register',
      { body: { email, password: PASSWORD, name: 'Ada Owner' } },
    );
    if (created.status !== 201 && created.status !== 200) {
      throw new Error(`register → HTTP ${created.status}`);
    }
    user = {
      email,
      password: PASSWORD,
      userId: created.body.user.id,
      handle: created.body.user.handle,
      name: created.body.user.name,
      accessToken: await freshToken({ email, password: PASSWORD } as E2eUser),
    };
    note(`registered ${user.handle} (${user.userId})`);

    // `openParty` drives the real login form — see its header for why the
    // session is not seeded into localStorage.
    party = await openParty(browser, user);
    page = party.page;
  });

  test.afterAll(async () => {
    if (workspaceId && !process.env.VESSEL_E2E_KEEP) {
      const { status } = await api('DELETE', `/workspaces/${workspaceId}`);
      note(`DELETE /workspaces/${workspaceId} → ${status}`);
    } else if (workspaceId) {
      note(`VESSEL_E2E_KEEP set — leaving workspace ${workspaceId} running`);
    }
    await closeParty(party, 't111');
    note(`RESULT ${JSON.stringify(record, null, 1)}`);
  });

  // ── 1 ──────────────────────────────────────────────────────────────────────

  test('the brief is accepted at once and the workbench waits, not the browser', async () => {
    test.setTimeout(600_000);

    interface CreateBody {
      workspace?: { id: string; template?: string | null; status?: string };
      thread?: { id: string };
      provisioning?: boolean;
      statusUrl?: string;
    }

    await page.getByTestId('new-workspace').click();
    await page.getByTestId('create-mode-brief').click();
    await page.getByTestId('create-brief').fill(BRIEF);
    // Explicit, and it matters: `routeBrief` consults the mobile word list only
    // when the target is not already `web`.
    await page.getByTestId('create-target-web').click();

    // SUBMIT, AND CLICK AGAIN IF THE REQUEST NEVER LANDS.
    //
    // This machine is a laptop that also builds images and boots containers for
    // other work, and every container that comes up attaches a veth to a
    // bridge. Chromium treats an interface appearing as a network change and
    // fails everything in flight with `net::ERR_NETWORK_CHANGED` — which is how
    // T105 lost five creates in a row, and it is not a fact about this
    // application. Three of this test's own runs saw it: twice it killed the
    // RSC fetch behind `router.push`, once it killed `POST /workspaces` itself
    // before the server ever saw it.
    //
    // So the click is retried the way a person retries it — the dialog stays
    // open on a failure with the brief still in it, deliberately (see
    // `CreateWorkspaceDialog.submit`) — with ONE precaution that matters more
    // than the retry: before clicking again, the account's workspace list is
    // read. If the server took the first request after all, a second click
    // would boot a second container on a host that has room for one, so that
    // case records the id (so the teardown can delete it) and fails instead.
    //
    // The response is read off the WIRE, not out of the UI: `provisioning:
    // true` and the thread id are two of the three facts this step exists to
    // prove, and the page renders neither.
    const isCreate = (response: { request(): { method(): string }; url(): string }) =>
      response.request().method() === 'POST' && response.url().endsWith('/workspaces');

    let answeredMs = 0;
    let createStatus = 0;
    let body: CreateBody | null = null;
    let attempts = 0;
    let clicked = 0;

    for (attempts = 1; attempts <= 3; attempts += 1) {
      const created = page.waitForResponse(isCreate, { timeout: 90_000 }).catch(() => null);
      clicked = Date.now();
      await page.getByTestId('create-submit').click();
      const response = await created;
      if (response) {
        answeredMs = Date.now() - clicked;
        createStatus = response.status();
        body = (await response.json().catch(() => null)) as CreateBody | null;
        break;
      }

      const listed = await api<Array<{ id: string }>>('GET', '/workspaces');
      const already = Array.isArray(listed.body) ? listed.body : [];
      if (already.length) {
        workspaceId = already[0]?.id ?? '';
        throw new Error(
          `the create request was lost under the page but the server made ` +
            `${already.map((w) => w.id).join(', ')} — not clicking again; the teardown ` +
            `will delete it`,
        );
      }
      note(`attempt ${attempts}: the create never reached the server — clicking again`);
      await expect(page.getByTestId('create-submit')).toBeEnabled({ timeout: 60_000 });
    }

    record.createAttempts = attempts;
    expect(body, 'POST /workspaces answered').not.toBeNull();

    // TAKEN OFF THE RESPONSE, NOT OFF THE URL, and taken FIRST. Everything
    // below this line can fail; a workspace whose id only ever existed in a
    // browser's address bar is a container nobody can delete afterwards.
    workspaceId = body?.workspace?.id ?? '';
    expect(workspaceId, 'the create hands back a workspace id').toMatch(/^[0-9a-f-]{36}$/);

    // THE 202 IS THE ASSERTION. Before T108 this route blocked for one to
    // twelve minutes and T105 measured three browser creates losing the
    // connection under it. Ten seconds is generous for something measured at
    // 46 ms; what would fail here is a regression back to a blocking create.
    expect(createStatus, 'POST /workspaces answers 202 Accepted').toBe(202);
    expect(answeredMs, 'the create answers immediately, not after a boot').toBeLessThan(30_000);

    // AND THEN THE NAVIGATION, WHICH IS ALLOWED TO NEED A SECOND GO.
    //
    // `handleCreate` does `router.push('/project/<id>')`, which in the App
    // Router is a fetch for an RSC payload — and that fetch is in flight during
    // the first seconds of a background provision, which is when the platform
    // attaches a container's veth to the bridge. Chromium sees the interface
    // change and fails everything in flight with `net::ERR_NETWORK_CHANGED`;
    // Next falls back to a hard navigation and that dies the same way. It is
    // the same error T105 measured five times against the blocking create, one
    // layer up: T108 stopped the CREATE being lost, and the navigation after it
    // is still exposed. So the create's promise — an id, in milliseconds — is
    // asserted strictly above, and the walk to the workspace is retried the way
    // a person would retry it, with which path was taken recorded either way.
    let navigatedBy = 'the application’s own router';
    try {
      await page.waitForURL(/\/project\/[0-9a-f-]{36}/, { timeout: 45_000 });
    } catch {
      navigatedBy = 'a retried navigation (the router’s was lost)';
      note('the client-side navigation was lost — going to the workspace directly');
      await expect(async () => {
        await page.goto(`/project/${workspaceId}`, { timeout: 60_000 });
        expect(page.url()).toContain(`/project/${workspaceId}`);
      }).toPass({ timeout: 180_000, intervals: [3_000] });
    }
    record.navigatedBy = navigatedBy;
    const navigationMs = Date.now() - clicked;

    expect(body?.provisioning, 'the wire says the workspace is still provisioning').toBe(true);
    expect(body?.workspace?.status, 'a provisioning workspace is `generating`').toBe('generating');
    expect(body?.statusUrl).toBe(`/workspaces/${workspaceId}/status`);
    threadId = body?.thread?.id ?? '';
    expect(threadId, 'the create hands back the thread the first run writes into')
      .toMatch(/^[0-9a-f-]{36}$/);

    // THE TEMPLATE THE BRIEF ROUTED TO. Not decoration: it is the difference
    // between a two-minute boot and a twelve-minute one, and between a cheap
    // turn and an expensive one.
    expect(body?.workspace?.template, 'the brief routed to web-blank').toBe('web-blank');

    // THE INTERSTITIAL, AND WHICH ONE IS THE HONEST ONE TO ASSERT ON.
    //
    // There are two. `WorkspaceGate` fills the editor column until the hub says
    // `workspace:joined` — but a join is an authorization answer about a
    // workspace ROW, not about a container, so the hub can and does let a
    // browser in while the container is still being claimed. Asserting the gate
    // is still closed is therefore a race against the socket, and it is a race
    // this test lost on a run where the navigation took the slow path. It is
    // recorded instead.
    //
    // The PREVIEW interstitial is about the container and nothing else:
    // `use-preview.ts` polls the status route and the readiness route, and
    // `preview-frame` is not mounted at all until the container is ready. While
    // `status` says `generating` there is no preview to show, and the pane
    // saying so — with the container status beside it — is the interstitial the
    // user is actually waiting in front of.
    record.workspaceGateShowing = await page
      .getByTestId('workspace-gate')
      .isVisible()
      .catch(() => false);

    // A workspace the dashboard just created opens with the preview already
    // showing (`?new=1`). A retried navigation has no flag, so it opens it by
    // hand; the button is a TOGGLE, so it is only clicked when it is off.
    const previewToggle = page.getByTestId('activity-preview');
    if (navigatedBy === 'the application’s own router') {
      await expect(previewToggle).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 });
    } else if ((await previewToggle.getAttribute('aria-pressed')) !== 'true') {
      await previewToggle.click();
    }
    await expect(page.getByTestId('preview-pane')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('preview-interstitial')).toBeVisible({ timeout: 60_000 });
    // Inside the collapsed details: present, not shown.
    await expect(page.getByTestId('preview-container-status')).toBeAttached();
    await expect(
      page.getByTestId('preview-frame'),
      'nothing is being previewed while the container is being built',
    ).toHaveCount(0);

    const status = await api<{ status: string; container: { status: string | null } | null }>(
      'GET',
      `/workspaces/${workspaceId}/status`,
    );
    expect(status.status).toBe(200);
    expect(status.body.status, 'the status route agrees it is generating').toBe('generating');

    record.workspaceId = workspaceId;
    record.threadId = threadId;
    record.template = body?.workspace?.template ?? null;
    record.createStatus = createStatus;
    record.createAnsweredMs = answeredMs;
    record.navigationMs = navigationMs;
    note(
      `created ${workspaceId} (template ${String(record.template)}) — 202 in ${answeredMs} ms, ` +
        `on the workspace ${navigationMs} ms after the click via ${navigatedBy}, thread ${threadId}`,
    );
  });

  // ── 2 ──────────────────────────────────────────────────────────────────────

  test('the first run streams into the panel and finishes', async () => {
    // The ceiling for the slowest measured generation plus the boot in front of
    // it. `settleRun` reports what it is waiting for every time the status
    // changes, so a run that is merely slow does not look like a hang.
    test.setTimeout(70 * 60 * 1_000);
    const started = Date.now();

    // 2a ── the container comes up and the workbench joins.
    await expect
      .poll(
        async () => {
          const { body } = await api<{
            status: string;
            terminationReason: string | null;
            container: { status: string | null } | null;
          }>('GET', `/workspaces/${workspaceId}/status`);
          // A provision that has already failed is not going to become ready,
          // and twenty minutes of polling would report it as a timeout — which
          // names the wrong thing. `provision` writes the reason on the row
          // before it rethrows, so it is here to be read.
          if (body?.status === 'failed') {
            throw new Error(
              `the workspace failed to provision: ${body.terminationReason ?? 'no reason given'}`,
            );
          }
          return `${String(body?.status)}/${body?.container?.status ?? '—'}`;
        },
        { timeout: 20 * 60 * 1_000, intervals: [5_000] },
      )
      .toMatch(/^(ready|ready_with_warnings)\/running$/);
    const provisionMs = Date.now() - started;
    record.provisionMs = provisionMs;
    note(`workspace ready and container running after ${Math.round(provisionMs / 1000)}s`);

    await expect(page.getByTestId('editor-area')).toBeVisible({ timeout: 5 * 60 * 1_000 });

    // 2b ── the run exists. See the header: the panel adopts a live run on its
    // FIRST mount for a workspace, so it is opened once there is one to adopt.
    await expect
      .poll(
        async () => {
          const { body } = await api<{ activeRun: RunView | null; run: RunView | null }>(
            'GET',
            `/threads/${threadId}`,
          );
          const run = body?.activeRun ?? body?.run ?? null;
          if (run?.id) firstRunId = run.id;
          return run?.id ?? '';
        },
        { timeout: 10 * 60 * 1_000, intervals: [3_000] },
      )
      .toMatch(/^[0-9a-f-]{36}$/);
    note(`first run ${firstRunId}`);
    record.firstRunId = firstRunId;

    // 2c ── the panel shows it. A reload is a fresh mount and therefore a
    // second chance to adopt; which path was taken is recorded either way.
    await openAgentView(page);
    let adoption = 'on first mount';
    try {
      await expect(page.locator(`[data-testid="agent-run"][data-run-id="${firstRunId}"]`))
        .toBeVisible({ timeout: 45_000 });
    } catch {
      note('the panel did not adopt the run on mount — reloading (see the header)');
      adoption = 'after a reload';
      await page.reload();
      await expect(page.getByTestId('editor-area')).toBeVisible({ timeout: 3 * 60 * 1_000 });
      await openAgentView(page);
      await expect(page.locator(`[data-testid="agent-run"][data-run-id="${firstRunId}"]`))
        .toBeVisible({ timeout: 120_000 });
    }
    record.panelAdoptedFirstRun = adoption;
    note(`the panel is showing the first run ${adoption}`);

    // 2d ── EVENTS ARE ARRIVING. `data-frames` is the panel's own count of
    // frames it has applied; a number that grows is a stream, and a timeline
    // row is that stream rendered.
    const framesAtFirstSight = await frameCount(page);
    await expect
      .poll(() => frameCount(page), { timeout: 10 * 60 * 1_000, intervals: [3_000] })
      .toBeGreaterThan(framesAtFirstSight);
    await expect(page.getByTestId('agent-timeline')).toBeVisible({ timeout: 5 * 60 * 1_000 });
    await expect
      .poll(async () => page.getByTestId('agent-tool-row').count(), {
        timeout: 10 * 60 * 1_000,
        intervals: [3_000],
      })
      .toBeGreaterThan(0);
    // While a run is live the composer offers Stop, never Send.
    await expect(page.getByTestId('agent-stop')).toBeVisible();
    await expect(page.getByTestId('agent-send')).toHaveCount(0);
    note('timeline rows are appearing and the composer is showing Stop');

    // 2e ── wait it out.
    const runStarted = Date.now();
    const run = await settleRun(page, firstRunId, {
      timeoutMs: 55 * 60 * 1_000,
      label: 'first',
    });
    const runMs = Date.now() - runStarted;
    record.firstRunMs = runMs;
    record.firstRunStatus = run.status;
    record.firstRunTerminationReason = run.terminationReason;
    record.firstRunCostUsd = run.costUsd;
    note(
      `first run finished ${run.status} (${run.terminationReason ?? '—'}) in ` +
        `${(runMs / 60_000).toFixed(1)} min, provider cost $${run.costUsd ?? '?'}`,
    );

    expect(
      ['succeeded', 'succeeded_with_warnings'],
      `the first run finished cleanly (error: ${run.error ?? 'none'})`,
    ).toContain(run.status);

    // The panel agrees the turn is over, and says so in both of the two places
    // it has to: the run block and the composer.
    await expect(
      page.locator(`[data-testid="agent-run"][data-run-id="${firstRunId}"][data-terminal="true"]`),
    ).toBeVisible({ timeout: 3 * 60 * 1_000 });
    await expect(page.getByTestId('agent-send')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('agent-stop')).toHaveCount(0);

    record.firstRunFrames = await frameCount(page);
  });

  // ── 3 ──────────────────────────────────────────────────────────────────────

  test('the preview renders the page the brief asked for', async () => {
    test.setTimeout(15 * 60 * 1_000);

    // The pane was opened in the first test to watch the interstitial and the
    // button is a TOGGLE, so clicking it blind here would close it.
    const previewButton = page.getByTestId('activity-preview');
    if ((await previewButton.getAttribute('aria-pressed')) !== 'true') await previewButton.click();
    await expect(previewButton).toHaveAttribute('aria-pressed', 'true');

    // The interstitial gives way to a frame ON ITS OWN — nothing here reloads
    // the pane, so this is `use-preview.ts`'s poll noticing the container came
    // up, which is the transition a person sees.
    await expect(page.getByTestId('preview-frame')).toBeVisible({ timeout: 10 * 60 * 1_000 });

    // POLLED, NEVER READ ONCE. A dev server rebuilding under the frame answers
    // an evaluate with "execution context was destroyed"; `previewSnapshot`
    // turns that into an empty reading, which is a retry.
    const { snapshot: shown, reloads } = await waitForPreviewText(page, SUBJECT, {
      timeoutMs: 8 * 60 * 1_000,
      label: 'first render',
    });

    expect(shown.title.trim(), 'the rendered document has a title').not.toBe('');
    expect(shown.html, 'it is the workspace’s own Next dev server').toContain('/_next/static');
    expect(shown.text, 'the brief’s subject is on the page').toContain(SUBJECT);

    record.previewTitle = shown.title.trim();
    record.previewTextLength = shown.text.length;
    record.previewReloadsToFirstRender = reloads;
    note(
      `preview title "${shown.title.trim()}", ${shown.text.length} characters of text, ` +
        `${reloads} reload(s) needed`,
    );
  });

  // ── 4 ──────────────────────────────────────────────────────────────────────

  test('a hand edit reaches the container’s disk', async () => {
    test.setTimeout(15 * 60 * 1_000);

    // 4a ── WHICH FILE. The Changes card is the run's own list of what it
    // wrote, which is the list a person would be looking at. The container is
    // then asked which of those files actually holds an email address, because
    // the second turn is going to be asked to change one and a turn told to
    // edit the wrong file proves nothing.
    const firstBlock = page.locator(
      `[data-testid="agent-run"][data-run-id="${firstRunId}"]`,
    );
    await expect(
      firstBlock.getByTestId('agent-changes'),
      'the first run reported the files it wrote',
    ).toBeVisible({ timeout: 2 * 60 * 1_000 });
    const changed = await firstBlock
      .locator('[data-testid="agent-change"]')
      .evaluateAll((rows) =>
        rows.map((row) => row.getAttribute('data-path') ?? '').filter(Boolean),
      );
    expect(changed.length, 'the Changes card lists at least one file').toBeGreaterThan(0);
    record.firstRunChangedFiles = changed;
    note(`the first run wrote ${changed.length} files: ${changed.slice(0, 12).join(', ')}`);

    const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
    const editable = changed.filter((path) => /\.(tsx|ts|jsx|js|mjs)$/.test(path));
    for (const path of editable) {
      const contents = await catInWorkspace(workspaceId, path).catch(() => '');
      if (EMAIL.test(contents)) {
        targetPath = path;
        break;
      }
    }
    if (!targetPath) {
      // The card can be short of a file when the agent used `patch`/`multiedit`
      // (which produce a `file_write` and no `file_patch`), so fall back to the
      // filesystem's own answer rather than editing a file at random.
      const found = await execInWorkspace(workspaceId, [
        'bash',
        '-lc',
        "grep -rlE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+[.][A-Za-z]{2,}' " +
          "--include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' . " +
          '| grep -v node_modules | sed "s|^[.]/||" | head -3',
      ]).catch(() => '');
      targetPath = found.trim().split('\n')[0] ?? '';
      if (targetPath) note(`no email in the Changes card — grep found ${targetPath}`);
    }
    expect(targetPath, 'a source file on disk carries a contact address').not.toBe('');
    record.targetPath = targetPath;

    // 4b ── TYPE IT, the way a person does: open the file from the explorer,
    // put the caret at the end, and add a line.
    await openFileByPath(page, targetPath);
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.type(MARKER_LINE);
    // Monaco's suggest widget swallows the first Ctrl+S if it is open.
    await page.keyboard.press('Escape');

    await expect
      .poll(() => modelText(page, targetPath), { timeout: 30_000 })
      .toContain(MARKER);

    // 4c ── SAVE, and count the writes. T081b's debounce means bytes on disk
    // are not by themselves proof that a save happened, so the WebSocket frame
    // is what is counted — exactly one, and no download (T085).
    const writesBefore = framesOf(party, 'file:write');
    await page.keyboard.press('Control+s');
    await expect
      .poll(() => framesOf(party, 'file:write') - writesBefore, { timeout: 60_000 })
      .toBe(1);
    expect(party.downloads, 'a save is not a download').toEqual([]);
    await expect(page.getByTestId(`tab-dirty-${targetPath}`)).toHaveCount(0, {
      timeout: 60_000,
    });

    // 4d ── AND THE CONTAINER AGREES. This is the only question a browser
    // cannot answer honestly about its own write.
    await expect
      .poll(() => catInWorkspace(workspaceId, targetPath), {
        timeout: 90_000,
        intervals: [2_000],
      })
      .toContain(MARKER);
    note(`hand edit saved into ${targetPath} and read back from the container`);
  });

  // ── 5 ──────────────────────────────────────────────────────────────────────

  test('the agent makes the change, keeps the hand edit, and the preview updates', async () => {
    test.setTimeout(40 * 60 * 1_000);

    // THE TURN MUST HAVE SOMETHING TO DO. A run that correctly decides the file
    // already says what it was asked to make it say writes nothing, shows no
    // patch card, and is indistinguishable from a broken one — which is how the
    // stamped address in `NEW_EMAIL` came to exist. This is the guard that keeps
    // that failure mode from ever being silent again.
    const before = await catInWorkspace(workspaceId, targetPath);
    expect(before, 'the address being asked for is not already there').not.toContain(NEW_EMAIL);
    expect(before, 'the hand-edited line is still on disk before the turn').toContain(MARKER);

    await openAgentView(page);
    const runsBefore = await page.locator('[data-testid="agent-run"]').count();

    await page.getByTestId('agent-prompt').fill(
      `In ${targetPath}, change the contact email address to ${NEW_EMAIL}. ` +
        `Leave the line "${MARKER_LINE}" that I added at the end of that file exactly ` +
        `as it is — do not move it, reformat it or delete it.`,
    );
    await page.getByTestId('agent-send').click();

    // The new run announces itself in two places; the id is taken from the DOM
    // and confirmed against the thread, so a mistaken read shows up here rather
    // than as a wait on the wrong run.
    await expect(page.locator('[data-testid="agent-run"]')).toHaveCount(runsBefore + 1, {
      timeout: 120_000,
    });
    await expect
      .poll(async () => (await lastRun(page).getAttribute('data-run-id')) ?? '', {
        timeout: 120_000,
      })
      .toMatch(/^[0-9a-f-]{36}$/);
    secondRunId = (await lastRun(page).getAttribute('data-run-id')) ?? '';
    expect(secondRunId, 'the second turn is a new run').not.toBe(firstRunId);
    record.secondRunId = secondRunId;
    note(`second run ${secondRunId}`);

    const started = Date.now();
    const run = await settleRun(page, secondRunId, {
      timeoutMs: 30 * 60 * 1_000,
      label: 'second',
    });
    const runMs = Date.now() - started;
    record.secondRunMs = runMs;
    record.secondRunStatus = run.status;
    record.secondRunTerminationReason = run.terminationReason;
    record.secondRunCostUsd = run.costUsd;
    record.asksAnswered = [...asksAnswered];
    note(
      `second run finished ${run.status} in ${(runMs / 60_000).toFixed(1)} min, ` +
        `provider cost $${run.costUsd ?? '?'}; asks answered: ` +
        `${asksAnswered.length ? asksAnswered.join(' | ') : 'none'}`,
    );
    expect(
      ['succeeded', 'succeeded_with_warnings'],
      `the second run finished cleanly (error: ${run.error ?? 'none'})`,
    ).toContain(run.status);

    // 5a ── THE DISK, FIRST. Two different facts, and neither of them is the
    // panel's opinion: the new address is in the file, and the human's line was
    // not collateral damage. They are asserted before anything about the UI so
    // that a failure here reads as "the agent did not do the work" rather than
    // as a missing test id.
    const after = await catInWorkspace(workspaceId, targetPath);
    expect(after, 'the new address is in the file').toContain(NEW_EMAIL);
    expect(after, 'the line the human added survived the agent’s edit').toContain(MARKER);
    note(`${targetPath} on disk now carries ${NEW_EMAIL} and still carries ${MARKER}`);

    // 5b ── THE PATCH CARD NAMES THE FILE. `agent-change` rows are folded from
    // the turn's `file_patch` frames, which the host builds from `edit`'s own
    // arguments — so this is the panel reporting what the tool call did, not
    // the test restating what it wanted. The panel state is printed first: when
    // this fails, the reason is almost always visible in it and not in the
    // locator.
    const secondBlock = page.locator(`[data-testid="agent-run"][data-run-id="${secondRunId}"]`);
    await expect(secondBlock).toHaveAttribute('data-terminal', 'true', { timeout: 3 * 60 * 1_000 });
    const panel = await page.locator('[data-testid="agent-run"]').evaluateAll((blocks) =>
      blocks.map((block) => ({
        runId: block.getAttribute('data-run-id'),
        terminal: block.getAttribute('data-terminal'),
        frames: block.getAttribute('data-frames'),
        changes: block.querySelectorAll('[data-testid="agent-change"]').length,
        chips: block.querySelectorAll('[data-testid="agent-file-chip"]').length,
      })),
    );
    note(`panel run blocks: ${JSON.stringify(panel)}`);
    record.panelRunBlocks = panel;

    await expect(secondBlock.getByTestId('agent-changes')).toBeVisible({ timeout: 120_000 });
    await expect(
      secondBlock.locator(`[data-testid="agent-change"][data-path="${targetPath}"]`),
      'the Changes card lists the file the turn was asked to edit',
    ).toHaveCount(1, { timeout: 120_000 });

    // 5c ── THE PREVIEW. HMR first, because that is what a user sees; a reload
    // afterwards, because a preview that only updates when it is reloaded is
    // still a preview that updates — and which of the two happened is a fact
    // worth recording rather than hiding behind a passing assertion.
    let previewPath = 'hot module replacement, with nothing pressed';
    let updateReloads = 0;
    try {
      await expect
        .poll(async () => (await previewSnapshot(page)).text, {
          timeout: 3 * 60 * 1_000,
          intervals: [3_000],
        })
        .toContain(NEW_EMAIL);
    } catch {
      note('the preview did not pick the change up on its own — pressing Reload');
      await page.getByTestId('preview-reload').click();
      const settled = await waitForPreviewText(page, NEW_EMAIL, {
        timeoutMs: 5 * 60 * 1_000,
        label: 'after the edit',
      });
      updateReloads = settled.reloads + 1;
      previewPath = `a reload of the frame (${updateReloads})`;
    }
    record.previewUpdatedVia = previewPath;
    record.previewUpdateReloads = updateReloads;
    note(`the preview shows ${NEW_EMAIL} via ${previewPath}`);
  });

  // ── 6 ──────────────────────────────────────────────────────────────────────

  test('what the two runs cost, and what the gates said', async () => {
    test.setTimeout(5 * 60 * 1_000);

    // 6a ── CREDITS AND PROVIDER COST, from the user's own summary route. The
    // two numbers are in different units and are never added: `providerCostUsd`
    // is Σ `llm_call_events.cost_usd` (a decimal STRING — do not parse it as a
    // float), `creditsCharged` is Σ of the debit ledger rows.
    const summary = await api<{
      totals: {
        providerCostUsd: string;
        llmCalls: number;
        creditsCharged: number;
        chargeEvents: number;
      };
      byRun: Array<{ key: string; providerCostUsd: string; creditsCharged: number }>;
    }>('GET', '/usage/summary?period=day');
    expect(summary.status).toBe(200);

    const perRun = Object.fromEntries(
      (summary.body.byRun ?? []).map((row) => [
        row.key,
        { providerCostUsd: row.providerCostUsd, creditsCharged: row.creditsCharged },
      ]),
    );
    record.usageTotals = summary.body.totals;
    record.usageFirstRun = perRun[firstRunId] ?? null;
    record.usageSecondRun = perRun[secondRunId] ?? null;

    note(
      `usage: $${summary.body.totals.providerCostUsd} across ` +
        `${summary.body.totals.llmCalls} LLM calls, ` +
        `${summary.body.totals.creditsCharged} credits over ` +
        `${summary.body.totals.chargeEvents} charge events`,
    );
    note(`  first  run ${firstRunId}: ${JSON.stringify(perRun[firstRunId] ?? null)}`);
    note(`  second run ${secondRunId}: ${JSON.stringify(perRun[secondRunId] ?? null)}`);

    // THE MODEL WAS ACTUALLY CALLED. Everything above this line could in
    // principle be satisfied by a template that already said "Ada"; a provider
    // cost cannot.
    expect(Number(summary.body.totals.providerCostUsd)).toBeGreaterThan(0);
    expect(summary.body.totals.llmCalls).toBeGreaterThan(0);

    // 6b ── THE GATE OUTCOMES. For a THREAD TURN they are not where a reader of
    // T101 would look: `enforceCleanBuild` belongs to the generation pipeline
    // and `thread-turn.ts` never calls it, so `runs.summary` holds
    // `{agentSessionId, agentMessageId, visionPrepass, attachmentPaths}` and
    // nothing about a build. What a turn does publish is its terminal STATUS —
    // `succeeded_with_warnings` is the degraded outcome — its
    // `termination_reason`, and any `[verify]` / `[scene]` lines the gates
    // wrote onto the stream. All three are read here, and the summary is read
    // straight out of the row so that the shape is evidence rather than a
    // claim.
    const rows = await psql(
      "select id || '|' || status || '|' || coalesce(termination_reason,'-') || '|' || " +
        `coalesce(summary::text,'null') from runs where id in ('${firstRunId}','${secondRunId}')`,
    ).catch((err: unknown) => `psql failed: ${String(err)}`);
    record.runRows = rows.split('\n');
    note(`runs rows:\n${rows}`);

    const verifyLines = await page
      .getByTestId('agent-note')
      .evaluateAll((notes) =>
        notes
          .map((el) => (el.textContent ?? '').trim())
          .filter((text) => text.startsWith('[verify]') || text.startsWith('[scene]')),
      );
    record.gateLines = verifyLines;
    note(
      verifyLines.length
        ? `gate lines on the stream:\n  ${verifyLines.join('\n  ')}`
        : 'no [verify]/[scene] lines on either turn — the clean-build gate is ' +
            'the generation pipeline’s, not a thread turn’s',
    );

    record.gateOutcomes = {
      firstRun: `${String(record.firstRunStatus)} / ${String(record.firstRunTerminationReason ?? '—')}`,
      secondRun: `${String(record.secondRunStatus)} / ${String(record.secondRunTerminationReason ?? '—')}`,
    };
  });
});
