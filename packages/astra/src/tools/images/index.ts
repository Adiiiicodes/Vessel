// `find_image` (flag `tools.findImage`, 21-phase3-design.md batch C): candidate stock photos for a page, answered by the host broker (the
// sandbox is offline and holds no image-provider key). Returns URLs to HOTLINK with alt text, the credit line and the license; it does
// not download anything. Which provider answers (Pexels, or Unsplash if the operator opted in) is the host's choice (`ASTRA_IMAGES_PROVIDER`).
import { z } from 'zod';
import { callBroker } from '../../broker/index.js';
import { defineParams, defineTool, optNum, optStr, type Field } from '../schema.js';
import type { ToolDefinition } from '../types.js';
import { wrapUntrusted } from '../web/untrusted.js';

const DESCRIPTION =
  'Find real stock photos for the page you are building. Returns candidate image URLs with alt text, credit line and license. ' +
  'Use the URL directly in an <img src> (hotlink; the host serves them, nothing is downloaded) and write the alt text given. ' +
  'The sandbox cannot load these URLs itself, so they will show as not loaded in inspect_preview; that is expected. ' +
  'Searches are limited per task: make each query specific (subject + mood, e.g. "barista pouring latte, warm light"). ' +
  'After choosing, call find_image once more with only `use` set to the ids you kept, so credits and provider obligations are recorded; show the credit line on the page when the result says to.';

const idList: Field = {
  zod: z.array(z.string()),
  json: { type: 'array', items: { type: 'string' }, description: 'Ids of the photos you kept (from an earlier find_image). Set this instead of query.' },
  optional: true,
  label: 'array',
};

const params = defineParams<{ query?: string; orientation?: string; count?: number; use?: string[] }>({
  query: optStr('What the photo shows (subject, setting, mood)'),
  orientation: optStr('landscape (default), portrait or squarish'),
  count: optNum('Candidates to return, 1 to 8 (default 4)'),
  use: idList,
});

interface Photo {
  id?: unknown;
  provider?: unknown;
  url?: unknown;
  alt?: unknown;
  width?: unknown;
  height?: unknown;
  attribution?: unknown;
  creditUrl?: unknown;
  license?: unknown;
}

export interface FindImageDeps {
  env: NodeJS.ProcessEnv;
  /** test seam */
  call?: typeof callBroker;
}

export function createFindImageTool(deps: FindImageDeps): ToolDefinition {
  const call = deps.call ?? callBroker;
  return defineTool({
    id: 'find_image',
    description: DESCRIPTION,
    params,
    async execute(args, ctx) {
      if (args.use?.length) {
        await ctx.metadata({ title: 'find_image use', metadata: {} });
        const done = (await call('find_image', { use: args.use }, { env: deps.env, signal: ctx.abort, retries: 0 })) as { note?: unknown } | null;
        return { title: 'find_image use', output: typeof done?.note === 'string' ? done.note : 'Recorded.', metadata: { used: args.use.length } };
      }
      const query = args.query?.trim();
      if (!query) throw new Error('find_image needs a query (or use: [ids] to report the photos you kept)');
      await ctx.metadata({ title: `find_image "${query.slice(0, 60)}"`, metadata: {} });
      const answer = (await call('find_image', { query, ...(args.orientation ? { orientation: args.orientation } : {}), ...(args.count !== undefined ? { count: args.count } : {}) }, { env: deps.env, signal: ctx.abort, retries: 1 })) as { provider?: unknown; photos?: Photo[] } | null;
      const photos = (Array.isArray(answer?.photos) ? answer.photos : []).filter((p) => typeof p.url === 'string' && typeof p.id === 'string');
      const body = photos.length
        ? photos
            .map((p, i) => `${i + 1}. id: ${String(p.id)}  ${String(p.width ?? '?')}x${String(p.height ?? '?')}\n   url: ${String(p.url)}\n   alt: ${String(p.alt ?? '')}\n   credit: ${String(p.attribution ?? '')} (${String(p.creditUrl ?? '')})`)
            .join('\n')
        : 'No photos found. Try a broader query.';
      const license = typeof photos[0]?.license === 'string' ? `\nLicense: ${photos[0].license}` : '';
      const credit = answer?.provider === 'unsplash' ? '\nUnsplash terms: show the credit line (photographer and Unsplash, linked) on the page for every Unsplash photo you use.' : '';
      return { title: `find_image "${query.slice(0, 60)}"`, output: `${wrapUntrusted('find_image', `${body}${license}`)}${credit}`, metadata: { results: photos.length } };
    },
  });
}
