// Request body schemas for the V1 routes. Unknown keys are stripped (same as the old Struct decoding).
import { z } from 'zod';

const timeSchema = z.object({ start: z.number().int().min(0), end: z.number().int().min(0).optional() });
const partId = z.string().startsWith('prt').optional();
const modelRef = z.object({ providerID: z.string(), modelID: z.string() });

export const promptPartSchema = z.discriminatedUnion('type', [
  z.object({
    id: partId,
    type: z.literal('text'),
    text: z.string(),
    synthetic: z.boolean().optional(),
    ignored: z.boolean().optional(),
    time: timeSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    id: partId,
    type: z.literal('file'),
    mime: z.string(),
    filename: z.string().optional(),
    url: z.string(),
    source: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    id: partId,
    type: z.literal('agent'),
    name: z.string(),
    source: z.object({ value: z.string(), start: z.number().int().min(0), end: z.number().int().min(0) }).optional(),
  }),
  z.object({
    id: partId,
    type: z.literal('subtask'),
    prompt: z.string(),
    description: z.string(),
    agent: z.string(),
    model: modelRef.optional(),
    command: z.string().optional(),
  }),
]);

/** Body of `POST /session/:id/message`. */
export const promptSchema = z.object({
  messageID: z.string().startsWith('msg').optional(),
  model: modelRef.optional(),
  agent: z.string().optional(),
  noReply: z.boolean().optional(),
  tools: z.record(z.string(), z.boolean()).optional(),
  format: z.record(z.string(), z.unknown()).optional(),
  system: z.string().optional(),
  variant: z.string().optional(),
  parts: z.array(promptPartSchema),
});
export type PromptInput = z.infer<typeof promptSchema>;

const permissionRule = z.object({ permission: z.string(), pattern: z.string(), action: z.enum(['allow', 'deny', 'ask']) });

/** Body of `POST /session` (empty body means `{}`). */
export const createSessionSchema = z.object({
  parentID: z.string().startsWith('ses').optional(),
  title: z.string().optional(),
  agent: z.string().optional(),
  model: z.object({ id: z.string(), providerID: z.string(), variant: z.string().optional() }).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  permission: z.array(permissionRule).optional(),
  workspaceID: z.string().optional(),
});

/** Body of `POST /permission/:requestID/reply`. */
export const permissionReplySchema = z.object({
  reply: z.enum(['once', 'always', 'reject']),
  message: z.string().optional(),
});
export type PermissionReply = z.infer<typeof permissionReplySchema>;

const posInt = z.number().int().positive().optional();

/** Body of `POST /session/:id/fork` and `/fork/run`: units per worker (omitted: the plan's own schedule), budgets, cap, or an existing `forkId` to run. */
export const forkSchema = z.object({
  groups: z.array(z.object({ unitIds: z.array(z.string()).min(1) })).optional(),
  forkId: z.string().optional(),
  maxSteps: posInt,
  maxOutputTokens: posInt,
  timeoutMs: posInt,
  maxConcurrent: posInt,
});
export type ForkInput = z.infer<typeof forkSchema>;

/** Body of `POST /session/:id/fork/join`. */
export const joinSchema = z.object({ forkId: z.string().min(1) });
