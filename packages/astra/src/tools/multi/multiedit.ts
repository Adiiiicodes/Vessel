import { readFile, stat } from 'node:fs/promises';
import { applyEdit, normalizeLineEndings } from '../edit.js';
import { defineParams, defineTool, objectArray, optBool, str } from '../schema.js';
import { countChanges, decodeWithBom, makePatch, splitBom } from '../support.js';
import type { ToolDefinition } from '../types.js';
import { checkLocation, commitPlans, countChars, MAX_BATCH_CHARS, relFile, resolveFile, type FilePlan } from './files.js';

export const MAX_EDITS = 60;
export const MAX_FILES = 25;

interface Edit {
  filePath: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

const params = defineParams<{ edits: Edit[] }>({
  edits: objectArray(
    {
      filePath: str('Absolute path of the file to change'),
      oldString: str('Exact text to replace; empty only to create a file that does not exist yet'),
      newString: str('Replacement text (must differ from oldString)'),
      replaceAll: optBool('Replace every occurrence instead of requiring a unique match'),
    },
    'The edits, in order. Several edits may target one file; they apply one after the other.',
  ),
});

const DESCRIPTION = [
  'Apply many exact-text edits, to one or several files, in a single call. Use it instead of separate edit calls whenever you already know more than one change to make.',
  'Edits to the same file run in the order given and each sees the result of the one before. A file is all-or-nothing: if any of its edits fails, that file is left untouched and the other files still apply.',
  'The result lists every edit as ok, FAILED or skipped; fix and resend only the ones that did not apply. Each edit follows the rules of the edit tool.',
  `Limits: ${MAX_EDITS} edits, ${MAX_FILES} files and ${MAX_BATCH_CHARS} characters of text per call; split bigger batches.`,
].join('\n');

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createMultiEditTool(): ToolDefinition {
  return defineTool({
    id: 'multiedit',
    description: DESCRIPTION,
    params,
    async execute(args, ctx) {
      const { edits } = args;
      if (edits.length === 0) throw new Error('edits is empty: give at least one edit.');
      if (edits.length > MAX_EDITS) throw new Error(`Too many edits (${edits.length}, the limit is ${MAX_EDITS}): split the batch into several calls.`);
      const chars = countChars(edits.flatMap((e) => [e.oldString, e.newString]));
      if (chars > MAX_BATCH_CHARS) throw new Error(`The edits carry ${chars} characters (the limit is ${MAX_BATCH_CHARS}): split the batch into several calls.`);

      // one group per file, in order of first appearance
      const groups = new Map<string, number[]>();
      edits.forEach((edit, i) => {
        const file = resolveFile(ctx, edit.filePath);
        groups.set(file, [...(groups.get(file) ?? []), i]);
      });
      if (groups.size > MAX_FILES) throw new Error(`Too many files (${groups.size}, the limit is ${MAX_FILES}): split the batch into several calls.`);

      /** edit index -> why it did not apply */
      const problems = new Map<number, string>();
      const planned: { plan: FilePlan; indexes: number[] }[] = [];
      for (const [file, indexes] of groups) {
        await checkLocation(ctx, file);
        const info = await stat(file).catch(() => undefined);
        let snapshot: string | undefined;
        let current: { bom: boolean; text: string } | undefined; // undefined: the file does not exist (yet)
        let failed: { at: number; message: string } | undefined;
        if (info?.isDirectory()) failed = { at: indexes[0] as number, message: `Path is a directory, not a file: ${file}` };
        else if (info) {
          const bytes = await readFile(file);
          snapshot = bytes.toString('utf8');
          current = decodeWithBom(bytes);
        }
        const before = current?.text ?? '';
        for (const at of indexes) {
          if (failed) break;
          const edit = edits[at] as Edit;
          try {
            if (edit.oldString === edit.newString) throw new Error('No changes to apply: oldString and newString are identical.');
            if (edit.oldString === '') {
              if (current) throw new Error('oldString cannot be empty when editing an existing file. Provide the exact text to replace, or use write for an intentional full-file replacement.');
              current = splitBom(edit.newString);
            } else {
              if (!current) throw new Error(`File ${file} not found`);
              current = applyEdit(current, edit.oldString, edit.newString, edit.replaceAll);
            }
          } catch (error) {
            failed = { at, message: messageOf(error) };
          }
        }
        if (failed || !current) {
          for (const at of indexes) problems.set(at, at === failed?.at ? `FAILED: ${failed.message}` : 'skipped (another edit to this file failed, so the file was left unchanged)');
          continue;
        }
        planned.push({ plan: { file, rel: relFile(ctx, file), existed: info !== undefined, bom: current.bom, before, after: current.text, snapshot }, indexes });
      }

      const diffOf = (plan: FilePlan): string => makePatch(plan.file, normalizeLineEndings(plan.before), normalizeLineEndings(plan.after));
      const errors = await commitPlans(
        ctx,
        planned.map((p) => p.plan),
        diffOf,
      );
      const filediffs: { file: string; patch: string; additions: number; deletions: number }[] = [];
      planned.forEach(({ plan, indexes }, i) => {
        const error = errors[i];
        if (error) for (const at of indexes) problems.set(at, `FAILED: ${error}`);
        else filediffs.push({ file: plan.file, patch: diffOf(plan), ...countChanges(plan.before, plan.after) });
      });

      const lines = edits.map((edit, i) => {
        const problem = problems.get(i);
        const rel = relFile(ctx, resolveFile(ctx, edit.filePath));
        return problem === undefined ? `[${i + 1}] ok ${rel}` : `[${i + 1}] ${rel}: ${problem}`;
      });
      const ok = edits.length - problems.size;
      if (ok === 0) throw new Error(`multiedit applied nothing.\n${lines.join('\n')}`);
      return {
        title: `${edits.length} edits`,
        output: [`multiedit: ${ok} of ${edits.length} edits applied across ${filediffs.length} of ${groups.size} files.`, ...lines].join('\n'),
        // `truncated` is set so the registry's generic head-cut never trims the per-edit report
        metadata: { diagnostics: {}, diff: filediffs.map((f) => f.patch).join('\n'), filediffs, applied: ok, failed: edits.length - ok, truncated: false },
      };
    },
  });
}
