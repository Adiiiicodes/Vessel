/**
 * Verification-build isolation.
 *
 * A generated app's preview is a long-lived `next dev` writing into `/app/.next`.
 * `next build` writes into the SAME directory by default. When a refine/audit turn ran
 * its verification build against a live preview (p5-admin-panel run-001), the production
 * chunk graph replaced the dev one underneath the running server: every route answered 500
 * (`Cannot find module './379.js'`), stylesheets 404'd, and it NEVER self-healed — the dev
 * server had already loaded the old manifests and nothing re-wrote them.
 *
 * The fix is to give verification builds their own dist dir. Next 14 has no `--distDir`
 * CLI flag on `next build`, so the mechanism is the `distDir` config option, which the
 * templates now read from `NEXT_DIST_DIR`:
 *
 *     // next.config.mjs
 *     distDir: process.env.NEXT_DIST_DIR || '.next',
 *
 * `npm run build:verify` sets that variable, so the live `.next` is never touched.
 * The throwaway dir is disposable build output, so it is excluded from the zip and the
 * dehydrate tarball exactly like `.source`.
 */

/** Throwaway dist dir a verification build writes into. Never served, never persisted. */
export const VERIFY_DIST_DIR = '.next-verify';

/** The env var Next reads via `distDir: process.env.NEXT_DIST_DIR || '.next'`. */
export const VERIFY_DIST_ENV = 'NEXT_DIST_DIR';

/** npm script name the templates expose for an isolated build. */
export const VERIFY_BUILD_SCRIPT = 'build:verify';

/**
 * The package.json `build:verify` script body. Takes the template's normal build body so
 * the crud tier keeps its `gen-manifest.mjs` step. The env var must sit on the `next build`
 * segment itself — prefixing a chain (`node gen-manifest.mjs && next build`) would scope it
 * to the FIRST command only, and `next build` would quietly write to `.next` again.
 */
export function buildVerifyScriptBody(normalBuildBody: string): string {
  const segments = normalBuildBody.split('&&');
  const last = segments.length - 1;
  segments[last] = ` ${VERIFY_DIST_ENV}=${VERIFY_DIST_DIR} ${(segments[last] ?? '').trim()}`;
  return segments.join('&&').trim();
}

/**
 * A shell command that runs the isolated verification build in `workDir`. Used when the
 * platform (not the model) drives the build; also the literal fallback we hand to older
 * projects whose package.json predates the `build:verify` script.
 */
export function buildVerifyBuildCommand(workDir = '/app'): string {
  return `cd ${workDir} && ${VERIFY_DIST_ENV}=${VERIFY_DIST_DIR} npm run build`;
}

/**
 * The single sentence every model-facing prompt uses in place of "run `npm run build`".
 * It names the script AND the raw env form, because a refine turn can land on a project
 * generated before `build:verify` existed.
 */
export const VERIFY_BUILD_INSTRUCTION =
  `run \`npm run ${VERIFY_BUILD_SCRIPT}\` (an isolated verification build — it writes to ` +
  `${VERIFY_DIST_DIR}/ so it can NEVER corrupt the live preview's .next; if that script is ` +
  `missing, run \`${VERIFY_DIST_ENV}=${VERIFY_DIST_DIR} npm run build\` instead). ` +
  `NEVER run a bare \`npm run build\` / \`next build\` — that overwrites the running dev ` +
  `server's chunks and takes every page down with a 500`;

/** The dist dir the preview's `next dev` serves from — the one worth protecting. */
export const LIVE_DIST_DIR = '.next';

/** Sentinel echoed by `buildProdChunksProbeCommand` when `.next` was clobbered. */
export const PROD_CHUNKS_SENTINEL = '__PROD_CHUNKS_IN_LIVE_DIST__';

/**
 * Detect the state where a production build has overwritten the LIVE `.next`.
 *
 * `next build` writes `.next/BUILD_ID`; `next dev` never does — it is the one
 * artefact that exists only after a production compile. So `BUILD_ID` present
 * in the dist dir a dev server is serving from is positive proof that the chunk
 * graph underneath it was replaced.
 *
 * This needs its own probe because the preview's HTTP health check cannot see
 * it. The dev server keeps answering `GET /` with 200 — it renders the document
 * fine — and only the `/_next/static/chunks/*` that document references 404, so
 * `probePreviewPortHealthy` reads "healthy" and the healer stands down. That is
 * exactly what happened on web run-4: the preview was dead in the browser for
 * the rest of the project's life while every host-side probe said it was up.
 */
export function buildProdChunksProbeCommand(workDir = '/app'): string {
  const dir = workDir.replace(/\/+$/, '');
  return `test -f ${dir}/${LIVE_DIST_DIR}/BUILD_ID && echo ${PROD_CHUNKS_SENTINEL} || true`;
}

/** Did the probe above find production output in the live dist dir? */
export function sawProdChunksInLiveDist(probeOutput: string): boolean {
  return probeOutput.includes(PROD_CHUNKS_SENTINEL);
}

/**
 * Remove the clobbered live dist dir so the dev server rebuilds it from source.
 *
 * Nothing repairs it in place: `next dev` read the old manifests at startup and
 * never re-reads them, which is why the reported symptom was permanent.
 */
export function buildLiveDistResetCommand(workDir = '/app'): string {
  return `rm -rf ${workDir.replace(/\/+$/, '')}/${LIVE_DIST_DIR}`;
}

/**
 * Remove the throwaway dir. Cheap, and keeps it out of anything that walks the workspace
 * before the exclusion lists get a chance to run.
 */
export function buildVerifyDistCleanupCommand(workDirs: string | string[] = '/app'): string {
  const dirs = (Array.isArray(workDirs) ? workDirs : [workDirs]).map(
    (d) => `${d.replace(/\/+$/, '')}/${VERIFY_DIST_DIR}`,
  );
  return `rm -rf ${dirs.join(' ')}`;
}
