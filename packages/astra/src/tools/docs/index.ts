// `docs_search` (phase 3 batch B, flag `tools.docs`): look up documentation baked into the sandbox image. No network, no broker, no search
// key, and no prompt-injection surface: every byte comes from the image, licence-recorded in MANIFEST.json (scripts/build-docs-bundle.mjs).
// Provided through `phase2.toolProviders` (phase2/builtin/docs.ts); the host opens `external_directory` for the bundle only with the flag
// (src/services/controller/astra-config.ts), so `read` can open the returned paths.
import path from 'node:path';
import { defineParams, defineTool, optNum, optStr, str } from '../schema.js';
import type { ToolDefinition } from '../types.js';
import { normalizeLibrary, type DocsBundle } from './search.js';

export { DEFAULT_DOCS_DIR, DocsBundle, normalizeLibrary, openBundle, readManifest } from './search.js';

const params = defineParams<{ query: string; library?: string; maxResults?: number }>({
  query: str('Words to look for: an API name, a component, a config option or a concept (e.g. "generateStaticParams", "useForm resolver")'),
  library: optStr('Limit the search to one bundled library by id (e.g. "next", "expo", "drizzle")'),
  maxResults: optNum('Results to return, 1 to 10 (default 5)'),
});

/** The description names the bundled libraries and versions, so it is fixed for the life of an instance like every other tool text. */
export function docsDescription(bundle: DocsBundle): string {
  const libs = bundle.manifest.libraries.map((l) => `${l.id} ${l.version}`).join(', ');
  return (
    'Search the documentation bundled with this sandbox. It works offline and matches the library versions this project installs. ' +
    'Use it before relying on an API you are not sure exists in the pinned version (Next.js 14 app router, Expo SDK 54, Drizzle, Zod 3 and others differ from newer releases you may remember). ' +
    'Returns file paths, headings and short snippets; open the best path with read (use its offset to jump to the section). ' +
    `Bundled: ${libs}. Libraries not listed here have no bundled docs.`
  );
}

export function createDocsTool(bundle: DocsBundle): ToolDefinition {
  return defineTool({
    id: 'docs_search',
    description: docsDescription(bundle),
    params,
    async execute(args, ctx) {
      const query = args.query.trim();
      if (!query) throw new Error('docs_search needs a query');
      await ctx.ask({ permission: 'docs_search', patterns: [query], always: ['*'], metadata: { query, library: args.library } });
      if (args.library && !bundle.libraryIds().includes(normalizeLibrary(args.library))) {
        throw new Error(`No bundled docs for "${args.library}". Available: ${bundle.libraryIds().join(', ')}.`);
      }
      const hits = bundle.search(query, { library: args.library, maxResults: args.maxResults });
      const title = `docs_search "${query.slice(0, 60)}"`;
      if (hits.length === 0) return { title, output: `No matches. Try other terms, or drop the library filter. Available: ${bundle.libraryIds().join(', ')}.`, metadata: { results: 0 } };
      const rows = hits.map((h, i) => {
        const file = path.posix.join(bundle.dir.replaceAll('\\', '/'), h.section.file);
        return `${i + 1}. ${file} (line ${h.section.line})\n   ${h.section.heading || '(top of file)'}\n   ${h.snippet}`;
      });
      return { title, output: `${rows.join('\n')}\nOpen a result with read (filePath + offset = its line).`, metadata: { results: hits.length } };
    },
  });
}
