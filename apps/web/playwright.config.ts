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
 * THREE THINGS THE BROWSER NEEDS TELLING, and each is a fact about this
 * deployment rather than a workaround:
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
 *
 * `workers: 1` and `fullyParallel: false` because the spec provisions ONE real
 * container and two browsers share it. Retries are 0 on purpose: a
 * collaboration test that passes on the second attempt has told you it is
 * flaky, and this suite's whole value is that it is not.
 */

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',

  // Provisioning happens in globalSetup; what is left inside a test is a
  // workspace join, a file open, a pty and an iframe. 3 minutes is generous for
  // that and short enough that a hung hub fails rather than hangs the run.
  timeout: 180_000,
  expect: { timeout: 30_000 },

  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: [['list']],

  use: {
    baseURL: process.env.VESSEL_E2E_BASE_URL ?? 'https://app.vessel.localhost',
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
    launchOptions: {
      args: [
        '--host-resolver-rules=MAP *.vessel.localhost 127.0.0.1',
        '--ignore-certificate-errors',
      ],
    },
  },

  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
