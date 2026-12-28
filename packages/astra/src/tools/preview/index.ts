// `inspect_preview` (flag `tools.inspectPreview`, 21-phase3-design.md batch C): runs the image's headless-Chromium probe against the running
// preview and returns TEXT findings only (console errors, failed requests, broken images, overflow at 1280 and 375px, empty sections,
// missing alt, low contrast, title/meta, LCP-ish timing). No model call, no broker, no network beyond the local preview.
//
// It spawns `node $PAGE_PROBE_PATH <url> --smoke --audit` as the harness user (the astra uid, already dropped) with the scrubbed env, one
// route at a time: the probe sweeps every `page-probe-*` Chromium at start, so concurrent runs would kill each other.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { defineParams, defineTool, type Field } from '../schema.js';
import { scrubbedEnv } from '../bash.js';
import type { ToolDefinition } from '../types.js';
import { formatInspections, inspect, parseProbeOutput, type Inspection } from './inspect.js';

export { formatInspections, inspect, isOfflineStockImage, parseProbeOutput } from './inspect.js';

export const DEFAULT_PROBE_PATH = '/opt/resources/page-probe.mjs';
export const DEFAULT_PREVIEW_URL = 'http://127.0.0.1:3000';
const MAX_ROUTES = 3;
const RUN_TIMEOUT_MS = 45_000;
const MAX_STDOUT_BYTES = 1_000_000;

const DESCRIPTION =
  'Open the running preview in a headless browser and report problems as text: HTTP status, console errors, failed requests, broken images, ' +
  'horizontal overflow at 1280px and 375px, empty sections, images without alt, low-contrast text, missing title/meta, load timing. ' +
  'Use it after a visible change, before you finish. Pass routes (default "/"); at most 3, each starting with "/". It does not take screenshots and costs no tokens beyond its text. ' +
  'Stock photos from unsplash/pexels never load in this sandbox; they are not reported as problems.';

const routesField: Field = {
  zod: z.array(z.string()),
  json: { type: 'array', items: { type: 'string' }, description: 'Paths to inspect, e.g. ["/", "/pricing"] (default ["/"], at most 3)' },
  optional: true,
  label: 'array',
};
const params = defineParams<{ routes?: string[] }>({ routes: routesField });

export type ProbeRunner = (input: { url: string; env: NodeJS.ProcessEnv; probePath: string; signal: AbortSignal }) => Promise<string>;

/** runs the probe once and returns its stdout; the real runner kills the process at the timeout and caps what it keeps */
export const runProbe: ProbeRunner = async ({ url, env, probePath, signal }) => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'inspect-preview-'));
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn('node', [probePath, url, '--smoke', '--audit', '--out', out], { env: scrubbedEnv(env), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let stdout = '';
      const finish = (fn: () => void): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = (): void => {
        child.kill('SIGKILL');
        finish(() => reject(new Error('Tool execution aborted')));
      };
      const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.toString('utf8');
      });
      child.once('error', (error) => finish(() => reject(error)));
      child.once('close', () => finish(() => resolve(stdout)));
    });
  } finally {
    await rm(out, { recursive: true, force: true }).catch(() => undefined);
  }
};

export interface InspectPreviewDeps {
  env: NodeJS.ProcessEnv;
  /** test seam */
  run?: ProbeRunner;
  /** `tools.failFast`: check that something listens on the preview port first and answer at once when nothing does (unset = always run the probe) */
  failFast?: boolean;
  /** test seam for the failFast check */
  reachable?: (url: string) => Promise<boolean>;
}

const REACH_TIMEOUT_MS = 1000;

/** Whether a TCP connection to the origin of `url` succeeds within a second. A closed port answers in microseconds. */
export function previewReachable(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    let origin: URL;
    try {
      origin = new URL(url);
    } catch {
      resolve(true); // not a URL we can judge: let the probe run and report
      return;
    }
    const socket = net.connect({ host: origin.hostname, port: Number(origin.port || (origin.protocol === 'https:' ? 443 : 80)) });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(REACH_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * The page probe boots a headless Chromium and waits for a navigation; against a port nobody listens on it spent 24 s and then
 * reported only that Chromium "did not come up" (doc 36, T2s47), a message that taught the model nothing. This says what is true.
 */
export const NO_PREVIEW_NOTE = (base: string): string =>
  `no dev server is listening on ${base}, so there is nothing to inspect. On a first build the platform starts the preview after your turn; ` +
  'skip this check, or start your own dev server in the background first and wait until it answers.';

/** `/path?x=1` only: anything with a scheme or a host would send the browser somewhere else than the preview */
export function routeUrl(base: string, route: string): string | null {
  if (!route.startsWith('/') || route.startsWith('//') || route.includes('\\')) return null;
  try {
    const url = new URL(route, base);
    return url.origin === new URL(base).origin ? url.href : null;
  } catch {
    return null;
  }
}

export function createInspectPreviewTool(deps: InspectPreviewDeps): ToolDefinition {
  const run = deps.run ?? runProbe;
  return defineTool({
    id: 'inspect_preview',
    description: DESCRIPTION,
    params,
    async execute(args, ctx) {
      const base = deps.env['ASTRA_PREVIEW_URL'] || DEFAULT_PREVIEW_URL;
      const routes = [...new Set(args.routes?.length ? args.routes : ['/'])];
      if (routes.length > MAX_ROUTES) throw new Error(`inspect_preview takes at most ${MAX_ROUTES} routes per call`);
      const urls = routes.map((route) => {
        const url = routeUrl(base, route);
        if (!url) throw new Error(`"${route.slice(0, 60)}" is not a route: pass paths on the preview such as "/" or "/pricing"`);
        return url;
      });
      await ctx.metadata({ title: `inspect_preview ${routes.join(' ')}`, metadata: {} });
      if (deps.failFast && !(await (deps.reachable ?? previewReachable)(base))) {
        const results = routes.map((route): Inspection => ({ route, reached: false, problems: [], notes: [NO_PREVIEW_NOTE(base)] }));
        return { title: `inspect_preview ${routes.join(' ')}`, output: formatInspections(results), metadata: { problems: 0, notInspected: results.length, noPreview: true } };
      }
      const results: Inspection[] = [];
      for (const [i, url] of urls.entries()) {
        let report = null;
        try {
          report = parseProbeOutput(await run({ url, env: deps.env, probePath: deps.env['PAGE_PROBE_PATH'] || DEFAULT_PROBE_PATH, signal: ctx.abort }));
        } catch (error) {
          if (ctx.abort.aborted) throw error;
        }
        results.push(inspect(routes[i] as string, report));
      }
      return { title: `inspect_preview ${routes.join(' ')}`, output: formatInspections(results), metadata: { problems: results.reduce((n, r) => n + r.problems.length, 0), notInspected: results.filter((r) => !r.reached).length } };
    },
  });
}
