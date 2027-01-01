// Footage for the short film: dashboard, create dialog, teams, usage, workbench views, and two users
// collaborating (presence, locks, live edits, notepad, voice chat) on the brief's workspace. No model calls.
// Usage: node scripts/demo/record-features.mjs <workspace-id>
// Needs the demo account (DEMO.md). Creates a second account sam@vessel.test (password in a git-ignored file).
import { createRequire } from 'node:module';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const ROOT = new URL('../..', import.meta.url).pathname;
const require = createRequire(`${ROOT}apps/web/package.json`);
const { chromium } = require('@playwright/test');
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const WS = process.argv[2];
if (!WS) throw new Error('usage: node scripts/demo/record-features.mjs <workspace-id>');
const RAW = `${ROOT}docs/assets/raw-demo`;
const OUT = `${RAW}/features`;
mkdirSync(`${OUT}/stills`, { recursive: true });
const API = 'https://api.vessel.localhost';
const APP = 'https://app.vessel.localhost';
const ALEX = { email: 'alex@vessel.test', password: readFileSync(`${RAW}/demo-account-password.txt`, 'utf8').trim() };
const samFile = `${RAW}/second-account-password.txt`;
if (!existsSync(samFile)) writeFileSync(samFile, randomBytes(12).toString('base64url'));
const SAM = { email: 'sam@vessel.test', password: readFileSync(samFile, 'utf8').trim(), name: 'Sam Lee' };
const FILE = process.env.FILE ?? 'app/page.tsx';
const SAM_LINE = process.env.SAM_LINE ?? '{/* Sam: make the starfield drift a little faster */}';
// Open FILE in the explorer: expand its folders only while its row is not yet showing.
async function openInTree(page) {
  const row = page.getByTestId(`tree-row-${FILE}`);
  const parts = FILE.split('/');
  for (let i = 1; i < parts.length && !(await row.isVisible().catch(() => false)); i++) {
    await page.getByTestId(`tree-row-${parts.slice(0, i).join('/')}`).click().catch(() => {});
    await page.waitForTimeout(600);
  }
  await row.click().catch((e) => console.log('  (open file)', e.message.split('\n')[0]));
  await page.waitForTimeout(2000);
}

const call = async (method, path, body, token) => {
  const r = await fetch(`${API}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const token = async (u) => (await call('POST', '/auth/login', { email: u.email, password: u.password })).body?.tokens?.accessToken;

// Second account, once.
const reg = await call('POST', '/auth/register', { email: SAM.email, password: SAM.password, name: SAM.name });
console.log('register sam', reg.status);

const browser = await chromium.launch({
  args: [
    '--host-resolver-rules=MAP *.vessel.localhost 127.0.0.1', '--ignore-certificate-errors',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  ],
});
const t0 = Date.now();
const marks = {};
const mark = (k) => { marks[k] = +((Date.now() - t0) / 1000).toFixed(2); console.log(k, marks[k]); writeFileSync(`${OUT}/marks.json`, JSON.stringify(marks, null, 1)); };
async function party(label, user) {
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true, colorScheme: 'dark',
    permissions: ['microphone'], recordVideo: { dir: `${OUT}/${label}`, size: { width: 1440, height: 900 } },
  });
  const page = await ctx.newPage();
  await page.goto(`${APP}/login`);
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard', { timeout: 60000 });
  await page.waitForTimeout(1500);
  return { ctx, page };
}
const still = (page, name) => page.screenshot({ path: `${OUT}/stills/${name}.png` });
const soft = (p) => p.catch((e) => console.log('  (skipped)', e.message.split('\n')[0]));

// ── Alex: dashboard, the three ways to start, a team with Sam in it, usage ──
// The relative video clock is marked from Alex's first frame (t0 is taken before the first context).
const A = await party('alex', ALEX);
mark('a_dashboard'); await still(A.page, 'dashboard'); await A.page.waitForTimeout(2500);

await A.page.getByTestId('new-workspace').click(); await A.page.waitForTimeout(800);
await A.page.getByTestId('create-mode-template').click(); mark('a_templates'); await A.page.waitForTimeout(600);
await still(A.page, 'templates');
await soft(A.page.getByTestId('create-template-web-dashboard').click()); await A.page.waitForTimeout(1800);
await A.page.getByTestId('create-mode-import').click(); mark('a_import'); await A.page.waitForTimeout(500);
await A.page.getByTestId('create-repo-url').pressSequentially('https://github.com/vercel/next-learn', { delay: 35 });
await A.page.waitForTimeout(900); await still(A.page, 'import');
await A.page.getByTestId('create-mode-brief').click(); mark('a_brief'); await A.page.waitForTimeout(500);
await A.page.getByTestId('create-brief').pressSequentially('A habit tracker with a weekly streak chart.', { delay: 30 });
await A.page.waitForTimeout(900); await still(A.page, 'brief');
await A.page.keyboard.press('Escape'); await A.page.waitForTimeout(800);

mark('a_team');
// The team may exist from an earlier run; make it only when its pill is missing.
if (!(await A.page.getByRole('button', { name: 'Studio' }).first().isVisible().catch(() => false))) {
  await A.page.getByRole('button', { name: 'New team' }).click(); await A.page.waitForTimeout(600);
  await A.page.locator('#team-name').pressSequentially('Studio', { delay: 60 });
  await A.page.getByRole('button', { name: 'Create team' }).click(); await A.page.waitForTimeout(1500);
}
await soft(A.page.getByRole('button', { name: 'Studio' }).first().click()); await A.page.waitForTimeout(1200);
mark('a_invite');
await A.page.getByRole('button', { name: 'Invite' }).click(); await A.page.waitForTimeout(600);
await A.page.locator('#invite-email').pressSequentially(SAM.email, { delay: 45 });
await A.page.waitForTimeout(500); await still(A.page, 'invite');
await A.page.locator('#invite-email').press('Enter'); await A.page.waitForTimeout(2000);
await still(A.page, 'team-members');

// Attach the workspace to the team (the owner's act; the UI only picks a team at create time).
const at = await token(ALEX);
const teams = (await call('GET', '/teams', null, at)).body;
const studio = (teams.teams ?? teams).find?.((t) => t.name === 'Studio');
console.log('attach', (await call('POST', `/teams/${studio?.id}/workspaces/${WS}`, null, at)).status);

mark('a_usage');
await A.page.getByRole('link', { name: 'Usage' }).click(); await A.page.waitForTimeout(2500);
await soft(A.page.getByRole('button', { name: 'All time' }).click()); await A.page.waitForTimeout(1200);
await still(A.page, 'usage');
await soft(A.page.getByRole('button', { name: 'By run' }).click()); await A.page.waitForTimeout(1500);
await still(A.page, 'usage-runs');

// ── Alex in the workbench: editor, search, source control, command palette ──
mark('a_workbench');
await A.page.goto(`${APP}/project/${WS}`);
await A.page.getByTestId('editor-area').waitFor({ timeout: 120000 });
await A.page.waitForTimeout(6000);
if (!(await A.page.getByTestId('side-bar').isVisible().catch(() => false))) await A.page.getByTestId('activity-explorer').click();
if ((await A.page.getByTestId('activity-preview').getAttribute('aria-pressed')) !== 'true') await A.page.getByTestId('activity-preview').click();
await A.page.waitForTimeout(3000);
await openInTree(A.page);
mark('a_editor'); await still(A.page, 'editor');

await A.page.getByTestId('activity-search').click(); await A.page.waitForTimeout(500);
mark('a_search');
await A.page.getByTestId('search-input').pressSequentially(process.env.SEARCH ?? 'countdown', { delay: 60 });
await A.page.waitForTimeout(2500); await still(A.page, 'search');

await A.page.getByTestId('activity-scm').click(); await A.page.waitForTimeout(1500);
mark('a_scm'); await still(A.page, 'scm');
await soft(A.page.locator('[data-testid^="scm-file-unstaged-"]').first().click()); await A.page.waitForTimeout(2000);
await still(A.page, 'scm-diff');
await soft(A.page.locator('[data-testid^="scm-stage-all-"]').first().click()); await A.page.waitForTimeout(800);
await soft(A.page.getByTestId('scm-message').pressSequentially(process.env.COMMIT ?? 'Add the launch countdown', { delay: 40 }));
await A.page.waitForTimeout(600); await still(A.page, 'scm-commit');
await soft(A.page.getByTestId('scm-commit').click()); await A.page.waitForTimeout(1800);
mark('a_committed'); await still(A.page, 'scm-done');

mark('a_palette');
await A.page.keyboard.press('Control+Shift+P'); await A.page.waitForTimeout(600);
await A.page.keyboard.type('toggle', { delay: 80 }); await A.page.waitForTimeout(1200);
await still(A.page, 'palette');
await A.page.keyboard.press('Escape'); await A.page.waitForTimeout(500);

// Back to the file, so Sam's arrival lands on it.
await A.page.getByTestId('activity-explorer').click(); await A.page.waitForTimeout(600);
await openInTree(A.page);

// ── Sam joins: presence, a lock, a live edit with a remote cursor ──
const B = await party('sam', SAM);
mark('b_dashboard'); await still(B.page, 'sam-dashboard');
await B.page.goto(`${APP}/project/${WS}`);
await B.page.getByTestId('editor-area').waitFor({ timeout: 120000 });
await B.page.waitForTimeout(5000);
mark('a_presence'); await still(A.page, 'presence');
if (!(await B.page.getByTestId('side-bar').isVisible().catch(() => false))) await B.page.getByTestId('activity-explorer').click();
await openInTree(B.page);
mark('a_lock'); await still(A.page, 'lock');
const lines = B.page.locator('.monaco-editor .view-lines').first();
await soft(lines.click({ position: { x: 420, y: 60 } }));
await B.page.keyboard.press('End');
await B.page.keyboard.press('Enter');
mark('a_live_edit');
await B.page.keyboard.type(SAM_LINE, { delay: 55 });
await B.page.waitForTimeout(1500); await still(A.page, 'live-edit'); await still(B.page, 'sam-edit');
await B.page.keyboard.press('Shift+Home'); await B.page.waitForTimeout(1500);
await still(A.page, 'remote-selection');

// ── Shared notepad ──
await A.page.getByTestId('activity-notes').click(); await B.page.getByTestId('activity-notes').click();
await A.page.waitForTimeout(1500);
mark('a_notepad');
await soft(B.page.locator('.notepad-surface [contenteditable=true]').first().click());
await B.page.keyboard.type(process.env.NOTE ?? 'Today: launch the Nebula page, then demo it on Friday', { delay: 45 });
await A.page.waitForTimeout(1500); await still(A.page, 'notepad');

// ── Voice chat ──
mark('a_voice');
await soft(A.page.getByRole('button', { name: 'Join voice chat' }).click()); await A.page.waitForTimeout(1500);
await soft(B.page.getByRole('button', { name: 'Join voice chat' }).click()); await A.page.waitForTimeout(3000);
await A.page.getByTestId('activity-voice').click(); await A.page.waitForTimeout(1500);
mark('a_voice_joined'); await still(A.page, 'voice'); await still(B.page, 'sam-voice');
await A.page.waitForTimeout(3000);
await soft(A.page.getByRole('button', { name: 'Leave voice chat' }).click());
await soft(B.page.getByRole('button', { name: 'Leave voice chat' }).click());
mark('end');

await B.ctx.close(); await A.ctx.close(); await browser.close();
console.log('done');
