// Phase 3 batch A (21-phase3-design.md, 18-research-round2.md C1/C2/C12): fewer, bigger steps and less output.
//  - `tools.multiOp`: adds `read_many`, `multiedit`, `write_files` through the `toolProviders` seam (tools/multi/*). They are in the
//    tool list from step 1 or never (frozen prefix).
//  - `prompt.batchNudge`: ONE short persisted synthetic user message per session, appended after the first build-class step that
//    called tools. The history only grows, so no stored cache unit is invalidated (18 C1: a tail nudge that is dropped again costs a
//    re-miss every step). It goes through `ctx.append` in `postStep`, the same path as the stuck nudge and the prefix deltas: a
//    `requestPrepare` message patch would lose to the first defined patch of another hook (hooks.ts), so cacheStable could drop it.
//    Text lives here, not in the prompt sets, so it is identical under `legacy` and `astra-v1`.
//  - `guard.rewrite`: a `write` (or a `write_files` entry) that re-sends most of an existing large file is refused once with a
//    message that points at edit/multiedit; the identical retry goes through, so a deliberate rewrite is never blocked for good.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { multiTools } from '../../tools/multi/index.js';
import type { HookContext } from '../hooks.js';
import type { Installer } from './index.js';

export const NUDGE_KIND = 'batching';
export const REWRITE_EVENT = 'astra.guard.rewrite';
export const DEFAULT_REWRITE_MIN_LINES = 80;
/** share of the new content that is already in the file above which a write counts as a rewrite */
export const REWRITE_OVERLAP = 0.6;
const NUDGE_SKIP_AGENTS = new Set(['plan', 'answer']);

/** Text of the nudge for the tools this request actually offers (gpt-style models get apply_patch and no multiedit/write_files). */
export function nudgeText(toolIds: readonly string[]): string {
  const multi = [
    toolIds.includes('read_many') ? 'read every file you need with one read_many call' : '',
    toolIds.includes('multiedit') ? 'make all the edits you already know with one multiedit call' : '',
    toolIds.includes('write_files') ? 'create up to 8 files with one write_files call' : '',
  ].filter(Boolean);
  return [
    'Work in as few steps as you can. When several things are independent, request them together in this one step instead of one per step:',
    multi.length > 0 ? `${multi.join('; ')}.` : 'issue all the reads, edits and writes you already know in a single response.',
    'Run a call alone only when it needs the result of an earlier one. Change existing files with targeted edits, not whole-file rewrites.',
  ].join(' ');
}

const nonBlank = (text: string): string[] => text.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '');

/** Share of the new content's non-blank lines that already exist in the old content (multiset match, so repeated `}` lines do not inflate it). */
export function unchangedShare(before: string, after: string): number {
  const pool = new Map<string, number>();
  for (const line of nonBlank(before)) pool.set(line, (pool.get(line) ?? 0) + 1);
  const next = nonBlank(after);
  if (next.length === 0) return 0;
  let shared = 0;
  for (const line of next) {
    const left = pool.get(line) ?? 0;
    if (left > 0) {
      pool.set(line, left - 1);
      shared++;
    }
  }
  return shared / next.length;
}

const hash = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 16);

function minLinesOf(raw: Record<string, unknown>): number {
  const block = raw['rewrite'];
  const value = typeof block === 'object' && block !== null ? (block as { minLines?: unknown }).minLines : undefined;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_REWRITE_MIN_LINES;
}

export const install: Installer = (registry, features, _log, phase2) => {
  if (features.tools.multiOp) phase2.toolProviders.push(() => multiTools());

  if (features.prompt.batchNudge) {
    registry.register('batching-nudge', {
      postStep(ctx, step) {
        if (step.kind !== 'step' || step.toolCalls.length === 0 || NUDGE_SKIP_AGENTS.has(ctx.agent)) return;
        // once per session: the stored history is the memory, so a restart or a resume never repeats it
        const sent = ctx.messages().some((m) => m.parts.some((p) => p.type === 'text' && p.metadata?.['astra_hook'] === NUDGE_KIND));
        if (sent) return;
        ctx.append(nudgeText(step.request.tools.map((t) => t.id)), { kind: NUDGE_KIND });
      },
    });
  }

  if (features.guard.rewrite) {
    const minLines = minLinesOf(features.raw);
    const refused = new Set<string>();
    const counts = new Map<string, number>();
    const inspect = async (ctx: HookContext, tool: string, filePath: string, content: string): Promise<string | undefined> => {
      const directory = ctx.store?.getSession(ctx.sessionID)?.directory;
      if (!directory) return undefined;
      const file = path.isAbsolute(filePath) ? filePath : path.join(directory, filePath);
      const before = await readFile(file, 'utf8').catch(() => undefined);
      if (before === undefined) return undefined; // a new file
      const lines = before.split('\n').length - (before.endsWith('\n') ? 1 : 0);
      if (lines <= minLines) return undefined;
      const share = unchangedShare(before, content);
      if (share <= REWRITE_OVERLAP) return undefined;
      const key = `${ctx.sessionID}\0${file}\0${hash(content)}`;
      if (refused.has(key)) return undefined; // the same write again: the model means it
      refused.add(key);
      const count = (counts.get(ctx.sessionID) ?? 0) + 1;
      counts.set(ctx.sessionID, count);
      ctx.emit(REWRITE_EVENT, { sessionID: ctx.sessionID, tool, file, lines, unchanged: Math.round(share * 100), count });
      return `Not written: ${filePath} already exists (${lines} lines) and about ${Math.round(share * 100)}% of the content you sent is unchanged. Re-sending the whole file costs a lot of output for a small change. Change only the lines that differ with edit (or several changes, in one call, with multiedit when it is available). If you really do need to replace the whole file, send exactly the same write again.`;
    };
    registry.register('rewrite-guard', {
      async preTool(ctx, call) {
        const args = (typeof call.args === 'object' && call.args !== null ? call.args : {}) as { filePath?: unknown; content?: unknown; files?: unknown };
        const entries: { filePath: string; content: string }[] = [];
        if (call.tool === 'write' && typeof args.filePath === 'string' && typeof args.content === 'string') entries.push({ filePath: args.filePath, content: args.content });
        if (call.tool === 'write_files' && Array.isArray(args.files)) {
          for (const row of args.files as { filePath?: unknown; content?: unknown }[]) {
            if (typeof row?.filePath === 'string' && typeof row.content === 'string') entries.push({ filePath: row.filePath, content: row.content });
          }
        }
        let deny: string | undefined;
        for (const entry of entries) deny ??= await inspect(ctx, call.tool, entry.filePath, entry.content);
        if (deny) return { deny };
      },
    });
  }
};
