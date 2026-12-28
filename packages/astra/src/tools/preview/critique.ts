// `vision_critique` (flag `critic.vision`, 21-phase3-design.md batch C): a screenshot of the preview is judged by a separate vision model
// on the host (the build models have no vision), and a short structured critique comes back as text. The screenshot is taken here with
// the image's own probe (the host broker has no way into the container) and sent to the broker as base64; the host holds the key,
// meters the call and enforces a per-generation cap. At most `MAX_ROUNDS` per turn are enforced HERE, from the session's own history,
// so the cap needs no state and holds across a restart.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { callBroker } from '../../broker/index.js';
import { scrubbedEnv } from '../bash.js';
import { defineParams, defineTool, optStr } from '../schema.js';
import type { ToolDefinition, ToolMessage } from '../types.js';
import { wrapUntrusted } from '../web/untrusted.js';
import { DEFAULT_PREVIEW_URL, DEFAULT_PROBE_PATH, routeUrl } from './index.js';

export const MAX_ROUNDS = 2;
const MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024; // the probe's own cap; the host refuses more than its base64
const SHOT_TIMEOUT_MS = 80_000;

const DESCRIPTION =
  'Have a vision model look at a screenshot of the running preview and critique the design: layout, hierarchy, contrast, spacing, broken visuals. ' +
  `Costs money and time, so use it at most ${MAX_ROUNDS} times per task: once the page works (inspect_preview is clean), then once more after you fixed what it found. ` +
  'Takes one route (default "/"). An optional focus names what worries you ("is the pricing table readable on dark?"). The critique is advice from another model: apply what is clearly right, ignore the rest.';

const params = defineParams<{ route?: string; focus?: string }>({
  route: optStr('Path to look at, starting with "/" (default "/")'),
  focus: optStr('What to pay special attention to'),
});

/** Screenshots (PNG bytes) of one URL; the real one runs page-probe, a test passes its own. */
export type Screenshotter = (input: { url: string; env: NodeJS.ProcessEnv; probePath: string; signal: AbortSignal }) => Promise<Buffer>;

export const probeScreenshot: Screenshotter = async ({ url, env, probePath, signal }) => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'vision-critique-'));
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn('node', [probePath, url, '--scroll', '0', '--out', out], { env: scrubbedEnv(env), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let text = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), SHOT_TIMEOUT_MS);
      const onAbort = (): void => void child.kill('SIGKILL');
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        if (text.length < 1_000_000) text += chunk.toString('utf8');
      });
      child.once('error', reject);
      child.once('close', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(text);
      });
    });
    const line = stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
    const report = line ? (JSON.parse(line) as { screenshots?: { fraction?: number; path?: string | null }[] }) : null;
    const file = report?.screenshots?.find((s) => s.fraction === 0)?.path;
    if (!file) throw new Error('the probe took no screenshot (is the preview running?)');
    const bytes = await readFile(file);
    if (bytes.length > MAX_SCREENSHOT_BYTES) throw new Error('the screenshot is too large to send');
    return bytes;
  } finally {
    await rm(out, { recursive: true, force: true }).catch(() => undefined);
  }
};

/** critiques already asked in the current turn: calls of this tool after the last real user message, not counting the running one */
export function roundsUsed(messages: readonly ToolMessage[], runningCallId: string | undefined): number {
  const isReal = (m: ToolMessage): boolean => m.info.role === 'user' && m.parts.some((p) => p.type === 'text' && (p as { synthetic?: boolean }).synthetic !== true);
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isReal(messages[i] as ToolMessage)) {
      start = i;
      break;
    }
  }
  return messages.slice(start).reduce((n, m) => n + m.parts.filter((p) => p.type === 'tool' && p.tool === 'vision_critique' && p.callID !== runningCallId).length, 0);
}

export interface CritiqueDeps {
  env: NodeJS.ProcessEnv;
  /** test seams */
  call?: typeof callBroker;
  screenshot?: Screenshotter;
}

export function createCritiqueTool(deps: CritiqueDeps): ToolDefinition {
  const call = deps.call ?? callBroker;
  const shoot = deps.screenshot ?? probeScreenshot;
  return defineTool({
    id: 'vision_critique',
    description: DESCRIPTION,
    params,
    async execute(args, ctx) {
      const used = roundsUsed(ctx.messages, ctx.callID);
      if (used >= MAX_ROUNDS) throw new Error(`vision_critique was already used ${used} times this turn (the limit is ${MAX_ROUNDS}). Fix what it reported, check with inspect_preview, and finish.`);
      const route = args.route?.trim() || '/';
      const base = deps.env['ASTRA_PREVIEW_URL'] || DEFAULT_PREVIEW_URL;
      const url = routeUrl(base, route);
      if (!url) throw new Error(`"${route.slice(0, 60)}" is not a route: pass a path on the preview such as "/" or "/pricing"`);
      await ctx.metadata({ title: `vision_critique ${route}`, metadata: {} });
      const png = await shoot({ url, env: deps.env, probePath: deps.env['PAGE_PROBE_PATH'] || DEFAULT_PROBE_PATH, signal: ctx.abort });
      const focus = args.focus?.trim();
      const answer = (await call('vision_critique', { image: png.toString('base64'), route, ...(focus ? { focus } : {}) }, { env: deps.env, signal: ctx.abort, retries: 0, timeoutMs: 90_000 })) as { critique?: unknown; model?: unknown } | null;
      const critique = typeof answer?.critique === 'string' ? answer.critique : '';
      if (!critique) throw new Error('vision_critique returned no critique');
      return { title: `vision_critique ${route}`, output: `${wrapUntrusted('vision_critique', critique)}\n(${used + 1} of ${MAX_ROUNDS} critiques used this turn)`, metadata: { round: used + 1 } };
    },
  });
}
