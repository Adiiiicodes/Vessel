// Shared by `multiedit` and `write_files` (phase 3 batch A): plan every file in memory, ask the SAME `edit` permission the
// single-file tools ask (one ask per file, all asks before any byte is written, so a denied path rejects the whole call exactly
// like `edit` would and leaves nothing half-applied), then write each file under the per-file lock.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock, writeWithDirs } from '../edit.js';
import { assertExternalDirectory, joinBom, makePatch } from '../support.js';
import type { ToolContext } from '../types.js';

/** Whole-call size cap on model-written text (~12k output tokens, 18 C2): a bigger call is cut off by `max_tokens` and arrives as a broken tool call. */
export const MAX_BATCH_CHARS = 48_000;

export interface FilePlan {
  file: string;
  /** relative to the worktree: what the permission rules and the report show */
  rel: string;
  existed: boolean;
  bom: boolean;
  before: string;
  after: string;
  /** the file's raw text when it was read, `undefined` when it did not exist: the write is refused if the disk moved on since */
  snapshot: string | undefined;
}

export const resolveFile = (ctx: ToolContext, filePath: string): string => (path.isAbsolute(filePath) ? filePath : path.join(ctx.directory, filePath));

export const relFile = (ctx: ToolContext, file: string): string => path.relative(ctx.worktree, file);

/** The external-directory rule the single-file tools check first; throws when it is denied. */
export async function checkLocation(ctx: ToolContext, file: string): Promise<void> {
  await assertExternalDirectory(ctx, file);
}

/**
 * Asks `edit` for every plan, then writes them. Returns one error text (or undefined) per plan. A permission error propagates
 * before anything is written.
 */
export async function commitPlans(ctx: ToolContext, plans: FilePlan[], diffOf: (plan: FilePlan) => string = (p) => makePatch(p.file, p.before, p.after)): Promise<(string | undefined)[]> {
  for (const plan of plans) {
    await ctx.ask({ permission: 'edit', patterns: [plan.rel], always: ['*'], metadata: { filepath: plan.file, diff: diffOf(plan) } });
  }
  const errors: (string | undefined)[] = [];
  for (const plan of plans) {
    errors.push(
      await withFileLock(plan.file, async () => {
        const now = await readFile(plan.file, 'utf8').catch(() => undefined);
        if (now !== plan.snapshot) return 'the file changed on disk after it was read, nothing was written; read it again and retry';
        await writeWithDirs(plan.file, joinBom(plan.after, plan.bom));
        ctx.fileEdited(plan.file);
        ctx.fileWatcherUpdated(plan.file, plan.existed ? 'change' : 'add');
        return undefined;
      }).catch((error: unknown) => (error instanceof Error ? error.message : String(error))),
    );
  }
  return errors;
}

export const countChars = (values: string[]): number => values.reduce((sum, v) => sum + v.length, 0);
