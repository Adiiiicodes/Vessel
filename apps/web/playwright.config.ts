/**
 * Playwright, pointed at the LIVE stack — not at a dev server this config
 * starts.
 *
 * There is deliberately no `webServer` block. The thing under test is the whole
 * deployment: Caddy terminating TLS at `app.vessel.localhost` and
 * `api.vessel.localhost`, the Next dev container behind it, the TypeScript API,
 * the Go auth service, the Go realtime hub, and a workspace container with a
 * dev server in it. A `webServer` that launched `next dev` on a loopback port
 * would test a different arrangement from the one the product is: a different
 * origin (so a different CORS answer), no edge (so no WebSocket upgrade through
 * a proxy), and no preview lane at all.
 *
 * FIVE THINGS THE BROWSER NEEDS TELLING, and each is a fact about this
 * deployment or about headless Chromium rather than a workaround:
 *
 *   ignoreHTTPSErrors      Caddy signs `*.vessel.localhost` with its own local
 *                          CA, which this machine's browser does not trust.
 *   --host-resolver-rules  a workspace's preview lane is
 *                          `<port>-<workspaceId>.live.vessel.localhost`, one DNS
 *                          label carrying both. /etc/hosts can name
 *                          `app.` and `api.` but not a wildcard, and the id is
 *                          minted per run, so the resolver rule is the only way
 *                          the preview iframe resolves at all.
 *   --ignore-certificate-errors
 *                          `ignoreHTTPSErrors` covers requests Playwright's
 *                          network stack sees; a cross-origin iframe's own
 *                          subresources are the browser's, and the flag is what
 *                          covers those.
 *   the three --disable-*  Chromium pauses `requestAnimationFrame` and throttles
 *   backgrounding flags    timers in a window that is not visible, and any spec
 *                          with two contexts always has one backgrounded. Two of
 *                          T082's latency runs timed out at 30 s over a relay
 *                          that was working perfectly. xterm draws on a rAF, so
 *                          without these an observer's terminal is simply blank.
 *
 * `workers: 1` and `fullyParallel: false` because the suite provisions ONE real
 * container and every spec shares it — and because two specs writing to one
 * workspace at once would be testing the harness, not the product. Retries are 0
 * on purpose: a test that passes on the second attempt has told you it is
 * flaky, and this suite's whole value is that it is not.
 */

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',

  // Provisioning happens in globalSetup; what is left inside a test is a
  // workspace join, a file open, a pty, an iframe — and, in `preview.spec.ts`,
  // a container stop and a resume, which is the reason this is four minutes
  // rather than the three T081 got away with.
  timeout: 240_000,
  expect: { timeout: 30_000 },

  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  // `list` for a human watching the run; the HTML report is what the CI job
  // uploads when something fails, and `open: 'never'` stops it launching a
  // browser on a runner that has no display.
  reporter: [['list'], ['html', { open: 'never' }]],

  use: {
    baseURL: process.env.VESSEL_E2E_BASE_URL ?? 'https://app.vessel.localhost',
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
    launchOptions: {
      args: [
        '--host-resolver-rules=MAP *.vessel.localhost 127.0.0.1',
        '--ignore-certificate-errors',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
      ],
    },
  },

  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
