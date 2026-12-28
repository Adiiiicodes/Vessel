import { promptText } from '../prompts/index.js';
import type { ToolDeps } from './deps.js';
import { defineParams, defineTool, optEnum, optNum, str } from './schema.js';
import type { ToolDefinition } from './types.js';

const TIMEOUT_MS = 25_000;
const EXA_URL = 'https://mcp.exa.ai/mcp';

const params = defineParams<{
  query: string;
  numResults?: number;
  livecrawl?: 'fallback' | 'preferred';
  type?: 'auto' | 'fast' | 'deep';
  contextMaxCharacters?: number;
}>({
  query: str('Websearch query'),
  numResults: optNum('Number of search results to return (default: 8)'),
  livecrawl: optEnum(
    ['fallback', 'preferred'],
    "Live crawl mode - 'fallback': use live crawling as backup if cached content unavailable, 'preferred': prioritize live crawling (default: 'fallback')",
  ),
  type: optEnum(
    ['auto', 'fast', 'deep'],
    "Search type - 'auto': balanced search (default), 'fast': quick results, 'deep': comprehensive search",
  ),
  contextMaxCharacters: optNum('Maximum characters for context string optimized for LLMs (default: 10000)'),
});

interface McpPayload {
  result?: { content?: Array<{ type?: string; text?: string }> };
}

function textOf(payload: string): string | undefined {
  const trimmed = payload.trim();
  if (!trimmed.startsWith('{')) return undefined;
  const data = JSON.parse(trimmed) as McpPayload;
  return data.result?.content?.find((item) => item.text)?.text;
}

/** The MCP reply is either plain JSON or an SSE stream whose `data:` lines carry the JSON. */
export function parseMcpResponse(body: string): string | undefined {
  const direct = body.trim() ? textOf(body) : undefined;
  if (direct) return direct;
  for (const line of body.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const found = textOf(line.substring(6));
    if (found) return found;
  }
  return undefined;
}

export function createWebSearchTool(deps: Pick<ToolDeps, 'env'>): ToolDefinition {
  return defineTool({
    id: 'websearch',
    description: promptText('tools/websearch.txt').replace('{{year}}', new Date().getFullYear().toString()),
    params,
    async execute(args, ctx) {
      const title = 'Exa Web Search';
      await ctx.metadata({ title: `${title} "${args.query}"`, metadata: { provider: 'exa' } });
      await ctx.ask({
        permission: 'websearch',
        patterns: [args.query],
        always: ['*'],
        metadata: {
          query: args.query,
          numResults: args.numResults,
          livecrawl: args.livecrawl,
          type: args.type,
          contextMaxCharacters: args.contextMaxCharacters,
          provider: 'exa',
        },
      });

      const key = deps.env['EXA_API_KEY'];
      const url = key ? `${EXA_URL}?exaApiKey=${encodeURIComponent(key)}` : EXA_URL;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('timeout')), TIMEOUT_MS);
      const onAbort = (): void => controller.abort(ctx.abort.reason);
      ctx.abort.addEventListener('abort', onAbort, { once: true });
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'web_search_exa',
            arguments: {
              query: args.query,
              type: args.type || 'auto',
              numResults: args.numResults || 8,
              livecrawl: args.livecrawl || 'fallback',
              contextMaxCharacters: args.contextMaxCharacters,
            },
          },
        }),
        signal: controller.signal,
      })
        .catch((error: unknown) => {
          if (!ctx.abort.aborted && controller.signal.aborted) throw new Error('web_search_exa request timed out');
          throw error;
        })
        .finally(() => {
          clearTimeout(timer);
          ctx.abort.removeEventListener('abort', onAbort);
        });
      if (!response.ok) throw new Error(`Request failed with status code: ${response.status}`);
      const result = parseMcpResponse(await response.text());

      return {
        output: result ?? 'No search results found. Please try a different query.',
        title: `${title}: ${args.query}`,
        metadata: { provider: 'exa' },
      };
    },
  });
}
