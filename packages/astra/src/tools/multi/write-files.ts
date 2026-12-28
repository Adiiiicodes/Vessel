import { readFile } from 'node:fs/promises';
import { defineParams, defineTool, objectArray, str } from '../schema.js';
import { countChanges, decodeWithBom, makePatch, splitBom } from '../support.js';
import type { ToolDefinition } from '../types.js';
import { checkLocation, commitPlans, countChars, MAX_BATCH_CHARS, relFile, resolveFile, type FilePlan } from './files.js';

// 8, not 25: a model counts files, not characters. Hard round 3 (2026-11-12): one call carrying a whole site ran 188 s to the 32k output cap
// and was cut off and lost (the character limit below is only checked once the call is complete).
export const MAX_WRITE_FILES = 8;

const params = defineParams<{ files: { filePath: string; content: string }[] }>({
  files: objectArray(
    {
      filePath: str('Absolute path of the file to write'),
      content: str('Complete file contents'),
    },
    'The files to write, each with its complete contents.',
  ),
});

const DESCRIPTION = [
  'Write several complete files in one call. Use it instead of separate write calls when you are creating or replacing more than one file.',
  'Each file is written whole, like the write tool: it is created (with its folders) or overwritten. To change part of an existing file use edit or multiedit instead.',
  'The result lists each file as ok or FAILED.',
  `Limits: ${MAX_WRITE_FILES} files and ${MAX_BATCH_CHARS} characters of content per call; split bigger batches into several calls.`,
  'A call longer than your output limit is cut off part way and NOTHING in it is written, so never put a whole app in one call.',
].join('\n');

export function createWriteFilesTool(): ToolDefinition {
  return defineTool({
    id: 'write_files',
    description: DESCRIPTION,
    params,
    async execute(args, ctx) {
      const { files } = args;
      if (files.length === 0) throw new Error('files is empty: give at least one file.');
      if (files.length > MAX_WRITE_FILES) throw new Error(`Too many files (${files.length}, the limit is ${MAX_WRITE_FILES}): split the batch into several calls.`);
      const chars = countChars(files.map((f) => f.content));
      if (chars > MAX_BATCH_CHARS) throw new Error(`The files carry ${chars} characters (the limit is ${MAX_BATCH_CHARS}): split the batch into several calls.`);

      const problems = new Map<number, string>();
      const planned: { plan: FilePlan; index: number }[] = [];
      const seen = new Set<string>();
      for (const [index, entry] of files.entries()) {
        const file = resolveFile(ctx, entry.filePath);
        if (seen.has(file)) {
          problems.set(index, 'FAILED: this path appears twice in the call; the first entry was kept');
          continue;
        }
        seen.add(file);
        await checkLocation(ctx, file);
        const bytes = await readFile(file).catch(() => undefined);
        const existing = bytes ? decodeWithBom(bytes) : undefined;
        const next = splitBom(entry.content);
        planned.push({
          index,
          plan: {
            file,
            rel: relFile(ctx, file),
            existed: existing !== undefined,
            bom: (existing?.bom ?? false) || next.bom,
            before: existing?.text ?? '',
            after: next.text,
            snapshot: bytes?.toString('utf8'),
          },
        });
      }

      const errors = await commitPlans(
        ctx,
        planned.map((p) => p.plan),
      );
      const filediffs: { file: string; patch: string; additions: number; deletions: number }[] = [];
      const wrote = new Map<number, string>();
      planned.forEach(({ plan, index }, i) => {
        const error = errors[i];
        if (error) problems.set(index, `FAILED: ${error}`);
        else {
          wrote.set(index, plan.existed ? 'updated' : 'created');
          filediffs.push({ file: plan.file, patch: makePatch(plan.file, plan.before, plan.after), ...countChanges(plan.before, plan.after) });
        }
      });

      const lines = files.map((entry, i) => {
        const rel = relFile(ctx, resolveFile(ctx, entry.filePath));
        const problem = problems.get(i);
        return problem === undefined ? `[${i + 1}] ok ${wrote.get(i)} ${rel}` : `[${i + 1}] ${rel}: ${problem}`;
      });
      if (wrote.size === 0) throw new Error(`write_files wrote nothing.\n${lines.join('\n')}`);
      return {
        title: `${files.length} files`,
        output: [`write_files: ${wrote.size} of ${files.length} files written.`, ...lines].join('\n'),
        metadata: { diagnostics: {}, filediffs, written: wrote.size, failed: files.length - wrote.size, truncated: false },
      };
    },
  });
}
