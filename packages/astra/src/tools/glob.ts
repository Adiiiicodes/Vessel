import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promptText } from '../prompts/index.js';
import type { ToolDeps } from './deps.js';
import { ripgrepGlob } from './ripgrep.js';
import { defineParams, defineTool, optStr, str } from './schema.js';
import { assertExternalDirectory } from './support.js';
import type { ToolDefinition } from './types.js';

const LIMIT = 100;

const params = defineParams<{ pattern: string; path?: string }>({
  pattern: str('The glob pattern to match files against'),
  path: optStr(
    'The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter "undefined" or "null" - simply omit it for the default behavior. Must be a valid directory path if provided.',
  ),
});

export function createGlobTool(deps: ToolDeps): ToolDefinition {
  return defineTool({
    id: 'glob',
    description: promptText('tools/glob.txt'),
    params,
    async execute(args, ctx) {
      await ctx.ask({
        permission: 'glob',
        patterns: [args.pattern],
        always: ['*'],
        metadata: { pattern: args.pattern, path: args.path },
      });

      let search = args.path ?? ctx.directory;
      search = path.isAbsolute(search) ? search : path.resolve(ctx.directory, search);
      const info = await stat(search).catch(() => undefined);
      if (info?.isFile()) throw new Error(`glob path must be a directory: ${search}`);
      await assertExternalDirectory(ctx, search, { bypass: false, kind: 'directory' });

      const files = await ripgrepGlob({
        rg: deps.rg,
        cwd: search,
        pattern: args.pattern,
        limit: LIMIT,
        signal: ctx.abort,
      });
      const truncated = files.length === LIMIT;

      const output: string[] = [];
      if (files.length === 0) output.push('No files found');
      if (files.length > 0) {
        output.push(...files.map((file) => path.resolve(search, file)));
        if (truncated) {
          output.push('');
          output.push(
            `(Results are truncated: showing first ${LIMIT} results. Consider using a more specific path or pattern.)`,
          );
        }
      }

      return {
        title: path.relative(ctx.worktree, search),
        metadata: { count: files.length, truncated },
        output: output.join('\n'),
      };
    },
  });
}
