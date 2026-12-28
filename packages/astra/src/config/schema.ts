// Validation of the V1 config shape (the former vendored harness's packages/core/src/v1/config/*). Validation only: the original
// parsed JSON is what gets merged and served, because zod re-orders known keys and permission rule order
// is significant (last match wins, 01 section 3.5).
import { z } from 'zod';
import { ConfigInvalidError } from './text.js';

const num = z.number();
const action = z.enum(['ask', 'allow', 'deny']);
const rule = z.union([action, z.record(z.string(), action)]);
// Keys the old schema types as a bare Action (no pattern map).
const ACTION_ONLY = new Set(['todowrite', 'question', 'webfetch', 'websearch', 'doom_loop']);

export const permissionSchema = z
  .union([action, z.record(z.string(), rule)])
  .superRefine((value, ctx) => {
    if (typeof value === 'string') return;
    for (const [key, entry] of Object.entries(value)) {
      if (ACTION_ONLY.has(key) && typeof entry !== 'string') {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} permission must be one of ask, allow, deny` });
      }
    }
  });

const optionsRecord = z.record(z.string(), z.unknown());
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().min(1);

const modelSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  family: z.string().optional(),
  release_date: z.string().optional(),
  attachment: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  temperature: z.boolean().optional(),
  tool_call: z.boolean().optional(),
  interleaved: z.union([z.literal(true), z.object({ field: z.enum(['reasoning', 'reasoning_content', 'reasoning_details']) })]).optional(),
  cost: z
    .object({
      input: num,
      output: num,
      cache_read: num.optional(),
      cache_write: num.optional(),
      context_over_200k: z
        .object({ input: num, output: num, cache_read: num.optional(), cache_write: num.optional() })
        .optional(),
    })
    .optional(),
  // `output` is REQUIRED alongside `context`; a bad value makes GET /config answer 400 (01 section 1.2).
  limit: z.object({ context: num, input: num.optional(), output: num }).optional(),
  modalities: z.object({ input: z.array(z.string()).optional(), output: z.array(z.string()).optional() }).optional(),
  experimental: z.boolean().optional(),
  status: z.enum(['alpha', 'beta', 'deprecated', 'active']).optional(),
  provider: z.object({ npm: z.string().optional(), api: z.string().optional() }).optional(),
  options: optionsRecord.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  variants: z.record(z.string(), z.looseObject({ disabled: z.boolean().optional() })).optional(),
});

const providerSchema = z.object({
  api: z.string().optional(),
  name: z.string().optional(),
  env: z.array(z.string()).optional(),
  id: z.string().optional(),
  npm: z.string().optional(),
  whitelist: z.array(z.string()).optional(),
  blacklist: z.array(z.string()).optional(),
  options: z
    .looseObject({
      apiKey: z.string().optional(),
      baseURL: z.string().optional(),
      enterpriseUrl: z.string().optional(),
      setCacheKey: z.boolean().optional(),
      timeout: z.union([positiveInt, z.literal(false)]).optional(),
      headerTimeout: z.union([positiveInt, z.literal(false)]).optional(),
      chunkTimeout: positiveInt.optional(),
    })
    .optional(),
  models: z.record(z.string(), modelSchema).optional(),
});

const agentSchema = z.looseObject({
  model: z.string().optional(),
  variant: z.string().optional(),
  temperature: num.optional(),
  top_p: num.optional(),
  prompt: z.string().optional(),
  tools: z.record(z.string(), z.boolean()).optional(),
  disable: z.boolean().optional(),
  description: z.string().optional(),
  mode: z.enum(['subagent', 'primary', 'all']).optional(),
  hidden: z.boolean().optional(),
  options: optionsRecord.optional(),
  color: z.union([z.string().regex(/^#[0-9a-fA-F]{6}$/), z.enum(['primary', 'secondary', 'accent', 'success', 'warning', 'error', 'info'])]).optional(),
  steps: positiveInt.optional(),
  maxSteps: positiveInt.optional(),
  permission: permissionSchema.optional(),
});

const agents = z.record(z.string(), agentSchema);
const unknownField = z.unknown().optional();

/** Top level is strict (an unknown key is a config error); nested objects ignore unknown keys. */
export const configSchema = z.strictObject({
  $schema: z.string().optional(),
  shell: z.string().optional(),
  logLevel: z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR']).optional(),
  server: unknownField,
  command: unknownField,
  skills: z.object({ paths: z.array(z.string()).optional(), urls: z.array(z.string()).optional() }).optional(),
  references: unknownField,
  reference: unknownField,
  watcher: unknownField,
  snapshot: z.boolean().optional(),
  plugin: unknownField,
  share: z.enum(['manual', 'auto', 'disabled']).optional(),
  autoshare: z.boolean().optional(),
  autoupdate: z.union([z.boolean(), z.literal('notify')]).optional(),
  disabled_providers: z.array(z.string()).optional(),
  enabled_providers: z.array(z.string()).optional(),
  model: z.string().optional(),
  small_model: z.string().optional(),
  default_agent: z.string().optional(),
  subagent_depth: nonNegativeInt.optional(),
  username: z.string().optional(),
  mode: agents.optional(),
  agent: agents.optional(),
  provider: z.record(z.string(), providerSchema).optional(),
  mcp: unknownField,
  formatter: unknownField,
  lsp: unknownField,
  instructions: z.array(z.string()).optional(),
  layout: unknownField,
  permission: permissionSchema.optional(),
  tools: z.record(z.string(), z.boolean()).optional(),
  attachment: unknownField,
  enterprise: unknownField,
  tool_output: z.object({ max_lines: positiveInt.optional(), max_bytes: positiveInt.optional() }).optional(),
  compaction: z
    .object({
      auto: z.boolean().optional(),
      prune: z.boolean().optional(),
      tail_turns: nonNegativeInt.optional(),
      preserve_recent_tokens: nonNegativeInt.optional(),
      reserved: nonNegativeInt.optional(),
    })
    .optional(),
  experimental: unknownField,
});

/** Legacy UI keys the old loader silently dropped before validation. */
const LEGACY_KEYS = ['theme', 'keybinds', 'tui'];

export function validateConfig(data: unknown, source: string): Record<string, unknown> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new ConfigInvalidError(source, 'config must be a JSON object');
  }
  const copy: Record<string, unknown> = { ...(data as Record<string, unknown>) };
  for (const key of LEGACY_KEYS) delete copy[key];
  const result = configSchema.safeParse(copy);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message }));
    const first = issues[0];
    const where = first && first.path.length ? ` at ${first.path.join('.')}` : '';
    throw new ConfigInvalidError(source, `Configuration is invalid${where}: ${first?.message ?? 'unknown issue'}`, issues);
  }
  return copy;
}
