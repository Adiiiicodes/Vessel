// Usage: node scripts/demo/record-take.mjs   (stack up, demo account registered; see DEMO.md)
// One clean demo take on the local stack, with scene markers (seconds into the video) for the edit.
// Spend: one brief build turn + one follow-up turn. Prints no credentials.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const ROOT = new URL('../..', import.meta.url).pathname;
const require = createRequire(`${ROOT}apps/web/package.json`);
const { chromium } = require('@playwright/test');
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const OUT = `${ROOT}docs/assets/raw-demo/take`;
const EMAIL = 'alex@vessel.test';
const PASSWORD = readFileSync(`${ROOT}docs/assets/raw-demo/demo-account-password.txt`, 'utf8').trim();
const BRIEF = 'A pomodoro timer with start, pause and reset, in a clean, minimal design.';
const FOLLOW_UP = 'Add a short break: when a focus session ends, start a 5-minute break automatically, and show whether it is focus or break time.';
const W = 1440, H = 900;

mkdirSync(OUT, { recursive: true });
const marks = {};
let t0;
const mark = (k) => { marks[k] = +((Date.now() - t0) / 1000).toFixed(2); console.log(k, marks[k]); writeFileSync(`${OUT}/marks.json`, JSON.stringify(marks, null, 1)); };
const pause = (ms) => page.waitForTimeout(ms);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: W, height: H }, ignoreHTTPSErrors: true, colorScheme: 'dark', recordVideo: { dir: OUT, size: { width: W, height: H } } });
const page = await ctx.newPage();
t0 = Date.now();

// Landing
await page.goto('https://app.vessel.localhost/');
await page.waitForLoadState('networkidle').catch(() => {});
mark('landing');
await pause(3000);
for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 250); await pause(500); }
await pause(1500);

// Sign in
await page.goto('https://app.vessel.localhost/login');
await page.getByLabel('Email').waitFor();
mark('login');
await page.getByLabel('Email').pressSequentially(EMAIL, { delay: 40 });
await page.getByLabel('Password').fill(PASSWORD);
await pause(500);
await page.getByRole('button', { name: 'Sign in' }).click();
await page.waitForURL('**/dashboard', { timeout: 60000 });
await pause(1500);
mark('dashboard');
await pause(4000);

// New workspace from a brief
await page.getByRole('button', { name: 'New workspace' }).click();
await pause(1200);
await page.getByRole('tab', { name: 'From a brief' }).click();
mark('dialog');
await pause(800);
await page.getByPlaceholder('Taken from the brief').pressSequentially('Focus timer', { delay: 50 });
await page.locator('textarea').first().pressSequentially(BRIEF, { delay: 30 });
await pause(1500);
mark('create');
await page.getByRole('button', { name: 'Create workspace' }).click();
await page.waitForURL('**/project/**', { timeout: 60000 });
mark('workbench');
console.log('workspace', page.url().split('/project/')[1]);

const transcript = page.getByTestId('agent-transcript');
const count = async (re) => ((await transcript.innerText().catch(() => '')).match(re) ?? []).length;
async function waitFor(fn, label, max = 15 * 60_000) {
  const s = Date.now();
  while (!(await fn())) { if (Date.now() - s > max) { mark(label + '_timeout'); return false; } await pause(1000); }
  mark(label); return true;
}
// First tool call = the agent is at work; outcome line = finished.
await waitFor(async () => (await count(/\b(read|write|glob)\b/g)) > 0, 'agent_start');
await waitFor(async () => (await count(/Finished|Failed|Stopped/g)) >= 1, 'brief_done');
await pause(6000);

// Preview: press Start and let it tick
const frame = page.frameLocator('iframe').first();
mark('preview_start_click');
await frame.getByRole('button', { name: /start/i }).first().click({ timeout: 20000 }).catch((e) => console.log('start click:', e.message.split('\n')[0]));
await pause(5000);

// Editor: open the component the agent wrote
await page.getByRole('button', { name: 'Explorer', exact: true }).click();
await pause(1200);
mark('editor');
await page.locator('[role=treeitem]').filter({ hasText: /^components$/ }).first().click().catch(() => {});
await pause(1000);
await page.locator('[role=treeitem]').filter({ hasText: /pomodoro|timer/i }).first().click().catch((e) => console.log('open file:', e.message.split('\n')[0]));
await pause(2500);
await page.mouse.move(700, 350);
for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, 200); await pause(600); }
await pause(1000);

// Terminal
mark('terminal');
await page.locator('.xterm').first().click().catch(() => {});
await pause(500);
await page.keyboard.type('ls', { delay: 80 });
await page.keyboard.press('Enter');
await pause(3000);

// Follow-up
await page.getByRole('button', { name: 'Agent', exact: true }).click();
await pause(1500);
mark('followup');
await page.getByTestId('agent-prompt').pressSequentially(FOLLOW_UP, { delay: 25 });
await pause(800);
await page.keyboard.press('Enter');
mark('followup_sent');
await waitFor(async () => (await count(/Finished|Failed|Stopped/g)) >= 2, 'followup_done');
await pause(5000);

// Preview shows the change
await page.getByRole('button', { name: 'Reload preview' }).click().catch(() => {});
await pause(6000);
mark('preview_after');
await frame.getByRole('button', { name: /start/i }).first().click({ timeout: 20000 }).catch((e) => console.log('start click 2:', e.message.split('\n')[0]));
await pause(8000);
mark('end');

await page.screenshot({ path: `${OUT}/final.png` });
await ctx.close();
await browser.close();
console.log('done');
