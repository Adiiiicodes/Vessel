import { defineParams, defineTool, str } from './schema.js';
import type { ToolDefinition } from './types.js';

const params = defineParams<{ tool: string; error: string }>({ tool: str(), error: str() });

/** X1 (09 section 3.16): keeps the first and last half of `text` with the omitted length; `cap` 0 (the default) leaves it whole. */
export function capEcho(text: string, cap: number): string {
  if (cap <= 0 || text.length <= cap) return text;
  const half = Math.floor(cap / 2);
  return `${text.slice(0, half)}
[... ${text.length - 2 * half} characters omitted ...]
${text.slice(text.length - half)}`;
}

/**
 * Internal repair target, never offered to the model: a tool call whose arguments fail to parse (for example JSON
 * cut off by `finish_reason: length`) is rewritten to this tool so the failure is reported back as a normal,
 * completed tool result instead of an error. The loop continues.
 */
export const createInvalidTool = (echoCapChars = 0): ToolDefinition =>
  defineTool({
    id: 'invalid',
    description: 'Do not use',
    params,
    async execute(args) {
      return {
        title: 'Invalid Tool',
        output: `The arguments provided to the tool are invalid: ${capEcho(args.error, echoCapChars)}`,
        metadata: {},
      };
    },
  });

export const invalidTool: ToolDefinition = createInvalidTool();
