/**
 * THE NAME, AND THE THINGS THE LANDING PAGE IS NOT ALLOWED TO SAY.
 *
 * This is the only spec in the directory that needs no workspace and no
 * session: it is the front door, served by the same `next dev` container behind
 * the same edge as everything else.
 *
 * WHY A TEST RATHER THAN A ONE-OFF GREP. The page it replaced advertised three
 * priced plans with per-plan container sizes, SSO, SAML and audit logs; a
 * `99.9% Uptime SLA` for a stack that runs on one laptop with no uptime
 * monitor; three testimonials attributed to named people at named companies,
 * each with an avatar pointing at a file that is not in `public/`; and "Join
 * thousands of developers who ship faster", written at a time when no human
 * being had ever successfully signed in. None of that was a bug anybody could
 * file. It was removed in T093, and the only thing that keeps it removed is a
 * check that runs — a marketing page is exactly the surface where a paragraph
 * gets pasted back in because it reads well.
 */

import { expect, test, type Page } from '@playwright/test';

import { newContext } from './support';

test.describe.configure({ mode: 'serial' });

/** The names this application used to have. `opencode` is excluded from the
 *  sweep deliberately — it is a real upstream dependency, not a stale brand. */
const OLD_BRANDS = [/codex/i, /microdolphin/i, /\bastra\b/i];

/** What the page said that was not true. */
const FABRICATIONS = [
  /\$\d/,
  /\/month/i,
  /\bpricing\b/i,
  /99\.9/,
  /uptime/i,
  /free trial/i,
  /Sarah Chen/i,
  /Marcus Johnson/i,
  /Emily Rodriguez/i,
];

let page: Page;

test.beforeAll(async ({ browser }) => {
  const context = await newContext(browser);
  page = await context.newPage();
});

test.afterAll(async () => {
  await page?.context().close();
});

test('the landing page is Vessel, and nothing on it is somebody else’s name', async () => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Vessel/);

  // THE MARKUP, not the rendered text: a brand hides in an alt attribute, a
  // meta tag, an image path or a title just as easily as in a paragraph, and
  // none of those are in `innerText`. Scripts, styles and preload links are
  // stripped first — a bundler's chunk hash is not a brand reference, and a
  // suite that failed on one would be teaching people to ignore it.
  const markup = await page.evaluate(() => {
    const clone = document.documentElement.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('script, style, link, noscript').forEach((node) => node.remove());
    return clone.outerHTML;
  });
  for (const brand of OLD_BRANDS) {
    expect(markup, `the page still carries ${brand}`).not.toMatch(brand);
  }

  await expect(page.locator('body')).toContainText(/development environment/i);
});

test('the page does not claim anything the repository cannot do', async () => {
  const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  for (const claim of FABRICATIONS) {
    expect(text, `the landing page says ${claim} again`).not.toMatch(claim);
  }
});

test('the sign-in link goes to the sign-in page', async () => {
  // Four of them, paired with four "create account" links — the page has a
  // header, a hero, a closing card and a footer, and a marketing page whose
  // call to action is only at the top is a page people leave.
  const signIn = page.getByRole('link', { name: /sign in/i });
  await expect(signIn.first()).toBeVisible();
  expect(await signIn.count()).toBeGreaterThanOrEqual(1);
  expect(await page.getByRole('link', { name: /create account|create an account/i }).count())
    .toBeGreaterThanOrEqual(1);

  await signIn.first().click();
  await page.waitForURL(/\/login/, { timeout: 60_000 });
  await expect(page.getByRole('heading', { name: /sign in to your account/i })).toBeVisible();
  await expect(page.locator('#email')).toBeVisible();
});
