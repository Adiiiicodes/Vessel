import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promptText } from '../prompts/index.js';
import { writeWithDirs } from './edit.js';
import { parsePatch, deriveNewContents, type Hunk } from './patch.js';
import { defineParams, defineTool, str } from './schema.js';
import { assertExternalDirectory, countChanges, decodeWithBom, joinBom, makePatch, splitBom } from './support.js';
import type { ToolDefinition, WatcherEvent } from './types.js';

type ChangeType = 'add' | 'update' | 'delete' | 'move';

interface FileChange {
  filePath: string;
  newContent: string;
  type: ChangeType;
  movePath?: string;
  diff: string;
  additions: number;
  deletions: number;
  bom: boolean;
}

const params = defineParams<{ patchText: string }>({
  patchText: str('The full patch text that describes all changes to be made'),
});

const rel = (ctx: { worktree: string }, file: string): string => path.relative(ctx.worktree, file).replaceAll('\\', '/');

export const applyPatchTool: ToolDefinition = defineTool({
  id: 'apply_patch',
  description: promptText('tools/apply_patch.txt'),
  params,
  async execute(args, ctx) {
    if (!args.patchText) throw new Error('patchText is required');

    let hunks: Hunk[];
    try {
      hunks = parsePatch(args.patchText).hunks;
    } catch (error) {
      throw new Error(`apply_patch verification failed: ${String(error)}`);
    }
    if (hunks.length === 0) {
      const normalized = args.patchText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
      if (normalized === '*** Begin Patch\n*** End Patch') throw new Error('patch rejected: empty patch');
      throw new Error('apply_patch verification failed: no hunks found');
    }

    // First pass: validate every hunk and compute the result without touching the disk.
    const changes: FileChange[] = [];
    let totalDiff = '';

    for (const hunk of hunks) {
      const filePath = path.resolve(ctx.directory, hunk.path);
      await assertExternalDirectory(ctx, filePath);

      if (hunk.type === 'add') {
        const content = hunk.contents.length === 0 || hunk.contents.endsWith('\n') ? hunk.contents : `${hunk.contents}\n`;
        const next = splitBom(content);
        const diff = makePatch(filePath, '', next.text);
        const { additions, deletions } = countChanges('', next.text);
        changes.push({ filePath, newContent: next.text, type: 'add', diff, additions, deletions, bom: next.bom });
        totalDiff += diff + '\n';
      } else if (hunk.type === 'update') {
        const info = await stat(filePath).catch(() => undefined);
        if (!info || info.isDirectory()) {
          throw new Error(`apply_patch verification failed: Failed to read file to update: ${filePath}`);
        }
        const source = decodeWithBom(await readFile(filePath));
        let newContent = source.text;
        let bom = source.bom;
        try {
          const update = deriveNewContents(filePath, hunk.chunks, joinBom(source.text, source.bom));
          newContent = update.content;
          bom = update.bom;
        } catch (error) {
          throw new Error(`apply_patch verification failed: ${String(error)}`);
        }
        const diff = makePatch(filePath, source.text, newContent);
        const { additions, deletions } = countChanges(source.text, newContent);
        const movePath = hunk.movePath ? path.resolve(ctx.directory, hunk.movePath) : undefined;
        await assertExternalDirectory(ctx, movePath);
        changes.push({
          filePath,
          newContent,
          type: hunk.movePath ? 'move' : 'update',
          ...(movePath ? { movePath } : {}),
          diff,
          additions,
          deletions,
          bom,
        });
        totalDiff += diff + '\n';
      } else {
        let source: { bom: boolean; text: string };
        try {
          source = decodeWithBom(await readFile(filePath));
        } catch (error) {
          throw new Error(
            `apply_patch verification failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        const diff = makePatch(filePath, source.text, '');
        changes.push({
          filePath,
          newContent: '',
          type: 'delete',
          diff,
          additions: 0,
          deletions: source.text.split('\n').length,
          bom: source.bom,
        });
        totalDiff += diff + '\n';
      }
    }

    const files = changes.map((change) => ({
      filePath: change.filePath,
      relativePath: rel(ctx, change.movePath ?? change.filePath),
      type: change.type,
      patch: change.diff,
      additions: change.additions,
      deletions: change.deletions,
      movePath: change.movePath,
    }));

    const relativePaths = changes.map((change) => rel(ctx, change.filePath));
    await ctx.ask({
      permission: 'edit',
      patterns: relativePaths,
      always: ['*'],
      metadata: { filepath: relativePaths.join(', '), diff: totalDiff, files },
    });

    // Second pass: apply.
    const updates: Array<{ file: string; event: WatcherEvent }> = [];
    for (const change of changes) {
      const edited = change.type === 'delete' ? undefined : (change.movePath ?? change.filePath);
      switch (change.type) {
        case 'add':
          await writeWithDirs(change.filePath, joinBom(change.newContent, change.bom));
          updates.push({ file: change.filePath, event: 'add' });
          break;
        case 'update':
          await writeWithDirs(change.filePath, joinBom(change.newContent, change.bom));
          updates.push({ file: change.filePath, event: 'change' });
          break;
        case 'move':
          if (change.movePath) {
            await writeWithDirs(change.movePath, joinBom(change.newContent, change.bom));
            await rm(change.filePath);
            updates.push({ file: change.filePath, event: 'unlink' });
            updates.push({ file: change.movePath, event: 'add' });
          }
          break;
        case 'delete':
          await rm(change.filePath);
          updates.push({ file: change.filePath, event: 'unlink' });
          break;
      }
      if (edited) ctx.fileEdited(edited);
    }
    for (const update of updates) ctx.fileWatcherUpdated(update.file, update.event);

    const summary = changes.map((change) => {
      if (change.type === 'add') return `A ${rel(ctx, change.filePath)}`;
      if (change.type === 'delete') return `D ${rel(ctx, change.filePath)}`;
      return `M ${rel(ctx, change.movePath ?? change.filePath)}`;
    });
    const output = `Success. Updated the following files:\n${summary.join('\n')}`;

    return { title: output, metadata: { diff: totalDiff, files, diagnostics: {} }, output };
  },
});
