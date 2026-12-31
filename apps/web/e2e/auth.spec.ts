/**
 * REGISTER, SIGN IN, STAY SIGNED IN — through the forms, against the real Go
 * auth service.
 *
 * This is the first thing in the suite and it is deliberately the smallest.
 * Everything else here needs a session, so if this file is red nothing after it
 * means anything, and the failure should say "authentication" rather than
 * "timed out waiting for the explorer".
 *
 * WHAT IS REAL. `POST /auth/register` and `POST /auth/login` reach `apps/auth`
 * through Caddy's `handle /auth/*`; the reply's `tokens.accessToken` is written
 * to localStorage AND to the `vessel-token` cookie `middleware.ts` gates on;
 * the reload asserts the OTHER half of the session — `AuthProvider` re-mounting
 * from scratch and validating the stored token against `GET /auth/me`. Until
 * T081 no human being had ever signed in to this application at all: authd has
 * no CORS layer, so every preflight from `app.vessel.localhost` was answered
 * `405` and the browser never sent the POST.
 */

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import { newContext, readState, signIn, waitForHydration } from './support';
import type { E2eState } from './state';

test.describe.configure({ mode: 'serial' });

let state: E2eState;
let context: BrowserContext;
let page: Page;

/** The banner the form paints for a rejected sign-in. Selected by its role:
 *  the forms render a refusal as `role="alert"` so it is announced, and that
 *  handle does not depend on a colour. There is no test id on it, and adding one to assert an error whose whole
 *  point is that it never varies would be adding a handle for one caller. */
const errorBanner = (target: Page) => target.locator('form [role="alert"]');

test.beforeAll(async ({ browser }) => {
  state = readState();
  context = await newContext(browser);
  page = await context.newPage();
});

test.afterAll(async () => {
  await context?.close();
});

test('a wrong password and an unknown address are refused with the SAME sentence', async () => {
  await page.goto('/login');
  await waitForHydration(page, '#email');

  const submit = page.getByRole('button', { name: /sign in/i });

  // A real account, the wrong password.
  await page.locator('#email').fill(state.owner.email);
  await page.locator('#password').fill('definitely-not-the-password');
  await submit.click();
  await expect(errorBanner(page)).toBeVisible();
  const wrongPassword = (await errorBanner(page).textContent())?.trim() ?? '';

  // An address with no account behind it at all.
  await page.locator('#email').fill(`nobody-${Date.now()}@vessel.test`);
  await page.locator('#password').fill('definitely-not-the-password');
  await submit.click();
  await expect(errorBanner(page)).toBeVisible();
  const unknownAddress = (await errorBanner(page).textContent())?.trim() ?? '';

  // THE POINT. If these two differed, every account on the platform would have
  // an "is this address registered" oracle available to anyone with a browser —
  // the same enumeration hole T077 closed on the team-invite route. They must
  // be one sentence, and it must not quote back what was typed.
  expect(unknownAddress).toBe(wrongPassword);
  expect(wrongPassword.length).toBeGreaterThan(0);
  expect(wrongPassword).not.toContain(state.owner.email);
  expect(wrongPassword).not.toMatch(/no such|not found|does not exist/i);

  // And a refusal is not a navigation: the browser is still on the form, and
  // nothing has been written into the session.
  await expect(page).toHaveURL(/\/login/);
  expect(await context.cookies()).not.toContainEqual(
    expect.objectContaining({ name: 'vessel-token' }),
  );
});

test('the right password reaches the dashboard, and the session is written twice', async () => {
  await signIn(page, state.owner);

  await expect(page.getByRole('heading', { name: 'All workspaces' })).toBeVisible();
  // The dashboard is where every login landed on "Critical Error" from the day
  // this platform gained a login until T093a — it read `team.teamId` off a body
  // whose field is `id` and destructured `{projects}` out of `{items}`. The
  // error boundary's own words are the assertion.
  await expect(page.getByText('Critical Error')).toHaveCount(0);

  // A session here is TWO facts, and seeding one of them is how T079's redirect
  // loop was possible: the cookie is what `middleware.ts` reads on a server
  // render, the localStorage key is what `api-client` puts in the Authorization
  // header. Both, written by the code that is supposed to write them.
  const cookie = (await context.cookies()).find((c) => c.name === 'vessel-token');
  expect(cookie?.value ?? '').toMatch(/^ey/);
  expect(await page.evaluate(() => window.localStorage.length)).toBeGreaterThan(0);
});

test('a reload keeps the session — the stored token is revalidated, not discarded', async () => {
  await page.reload();

  // A full page load remounts `AuthProvider`, which restores the token from
  // localStorage and then asks `GET /auth/me` whether it is still good. That
  // route lives in authd (`apps/auth/internal/httpapi/me.go`) and answers 401
  // without a token; if it were missing, the `.catch` arm would call
  // `removeToken()` and this reload would end on /login — which is exactly the
  // shape of failure that would otherwise be discovered by a user mid-edit.
  await expect(page).toHaveURL(/\/dashboard/);
  await expect(page.getByRole('heading', { name: 'All workspaces' })).toBeVisible();
  await expect(page.getByText('Critical Error')).toHaveCount(0);
});

test('a new account registers through the form and lands on a working dashboard', async ({
  browser,
}) => {
  const fresh = await newContext(browser);
  const freshPage = await fresh.newPage();
  try {
    const stamp = Date.now();
    await freshPage.goto('/register');
    await waitForHydration(freshPage, '#email');

    await freshPage.locator('#username').fill(`e2e-signup-${stamp % 1_000_000}`);
    await freshPage.locator('#email').fill(`t094-signup-${stamp}@vessel.test`);
    await freshPage.locator('#password').fill('C0llab-e2e!2345');
    await freshPage.locator('#confirmPassword').fill('C0llab-e2e!2345');
    await freshPage.getByRole('button', { name: /create account/i }).click();

    await freshPage.waitForURL(/\/dashboard/, { timeout: 60_000 });
    // A brand-new account owns nothing. The empty state is the correct answer
    // and it is a different code path from the populated one — the old page
    // threw inside render before it could reach either.
    await expect(freshPage.getByRole('heading', { name: 'All workspaces' })).toBeVisible();
    await expect(freshPage.getByText('No workspaces yet')).toBeVisible();
  } finally {
    await fresh.close();
  }
});
