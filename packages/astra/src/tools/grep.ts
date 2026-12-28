import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promptText } from '../prompts/index.js';
import type { ToolDeps } from './deps.js';
import { ripgrepGrep } from './ripgrep.js';
import { defineParams, defineTool, optStr, str } from './schema.js';
import { assertExternalDirectory, resolveReal } from './support.js';
import type { ToolDefinition } from './types.js';

const LIMIT = 100;

const params = defineParams<{ pattern: string; path?: string; include?: string }>({
  pattern: str('The regex pattern to search for in file contents'),
  path: optStr('The directory to search in. Defaults to the current working directory.'),
  include: optStr('File pattern to include in the search (e.g. "*.js", "*.{ts,tsx}")'),
});

export function createGrepTool(deps: ToolDeps): ToolDefinition {
  return defineTool({
    id: 'grep',
    description: promptText('tools/grep.txt'),
    params,
    async execute(args, ctx) {
      const empty = { title: args.pattern, metadata: { matches: 0, truncated: false }, output: 'No files found' };
      if (!args.pattern) throw new Error('pattern is required');

      await ctx.ask({
        permission: 'grep',
        patterns: [args.pattern],
        always: ['*'],
        metadata: { pattern: args.pattern, path: args.path, include: args.include },
      });

      const base = args.path ?? ctx.directory;
      const requested = path.isAbsolute(base) ? base : path.join(ctx.directory, args.path ?? '.');
      const requestedInfo = await stat(requested).catch(() => undefined);
      await assertExternalDirectory(ctx, requested, {
        bypass: false,
        kind: requestedInfo?.isDirectory() ? 'directory' : 'file',
      });

      // a file path searches the whole directory containing it (the old behaviour, not the single file)
      const search = resolveReal(requested);
      const info = await stat(search).catch(() => undefined);
      const cwd = info?.isDirectory() ? search : path.dirname(search);
      const result = await ripgrepGrep({
        rg: deps.rg,
        cwd,
        pattern: args.pattern,
        include: args.include,
        limit: LIMIT,
        signal: ctx.abort,
      });
      if (result.length === 0) return empty;

      const rows = result.map((item) => ({ path: path.resolve(cwd, item.path), line: item.line, text: item.text }));
      const truncated = rows.length === LIMIT;
      const total = rows.length;
      const output = [`Found ${total} matches${truncated ? ' (more matches available)' : ''}`];

      let current = '';
      for (const match of rows) {
        if (current !== match.path) {
          if (current !== '') output.push('');
          current = match.path;
          output.push(`${match.path}:`);
        }
        output.push(`  Line ${match.line}: ${match.text}`);
      }
      if (truncated) {
        output.push('');
        output.push('(Results truncated. Consider using a more specific path or pattern.)');
      }

      return { title: args.pattern, metadata: { matches: total, truncated }, output: output.join('\n') };
    },
  });
}
