/**
 * The agent end-to-end run — the same deployment, a different clock, and NO
 * `globalSetup`.
 *
 * THREE THINGS SEPARATE THIS FROM `playwright.config.ts`, and each is a fact
 * about what `agent-e2e.spec.ts` does rather than a preference.
 *
 *   NO FIXTURE.  The default config's `globalSetup` provisions a workspace over
 *                `POST /dev/workspaces` so that ten spec files can share one
 *                container. This spec creates its OWN workspace, from a brief,
 *                through the product's public route — that IS the first thing
 *                it asserts. Running the default setup as well would boot a
 *                second container on a host with 8 GB free and 16 GB of RAM,
 *                for a fixture nothing here reads. `globalTeardown` goes with
 *                it: this spec deletes what it made, in its own `afterAll`,
 *                because it is the only thing that knows the id.
 *
 *   THE CLOCK.   A brief's first run is a model building an application. T106
 *                measured 43 minutes for one; the fast ones are ten. Four
 *                minutes — the default config's timeout, sized for a container
 *                stop and a resume — is not a smaller version of that number,
 *                it is a different question.
 *
 *   NO HTML REPORT. `list` only. This run is watched while it happens, and a
 *                report directory written into `e2e/` would be a build
 *                artefact inside a source tree that is committed wholesale.
 *
 * Everything else — the resolver rule that makes `<port>-<id>.live.vessel.
 * localhost` resolve, the certificate flags for Caddy's local CA, the three
 * backgrounding flags, `workers: 1`, `retries: 0` — is INHERITED, deliberately.
 * Those are properties of this deployment and of headless Chromium, and a
 * second copy of them is a second place for them to drift.
 */

import { defineConfig } from '@playwright/test';

import base from '../playwright.config';

export default defineConfig({
  ...base,

  // Relative to THIS file, which lives in `e2e/` — so the directory is the
  // suite's own, and `testMatch` narrows it to the single spec. Pointing the
  // agent config at one file is what keeps `pnpm test:e2e` and
  // `pnpm test:e2e:agent` from being two names for the same run.
  testDir: '.',
  testMatch: /agent-e2e\.spec\.ts$/,

  globalSetup: undefined,
  globalTeardown: undefined,

  // 75 minutes is the ceiling for the slowest thing here — waiting out the
  // first run — and every other test in the file sets its own, smaller one.
  timeout: 75 * 60 * 1_000,
  expect: { timeout: 60_000 },

  // Out of `e2e/`, which is committed. Traces and screenshots from a failed run
  // belong beside the other suite's.
  outputDir: '../test-results/agent-e2e',

  reporter: [['list']],
});
