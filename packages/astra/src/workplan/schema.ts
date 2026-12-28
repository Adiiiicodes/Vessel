// The WorkPlan of docs/astra-rebuild/24 section 4.1: zod for validation, plain JSON on the wire. Caps are rejected, never truncated.
import { z } from 'zod';

export const MAX_PLAN_BYTES = 12 * 1024;
export const MAX_UNITS = 12;
export const MAX_PROBES = 5;
export const MAX_BRIEF_CHARS = 600;

const path = z.string().min(1);

export const probeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file'), path, minBytes: z.number().int().min(0).optional() }),
  z.object({ kind: z.literal('export'), file: path, symbol: z.string().min(1) }),
  z.object({ kind: z.literal('text'), file: path, includes: z.string().min(1) }),
  z.object({ kind: z.literal('route'), path }),
  z.object({ kind: z.literal('no-stub'), file: path }),
]);

export const unitSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'must be kebab-case'),
  title: z.string().min(1),
  kind: z.enum(['page', 'section', 'screen', 'feature', 'backend-module']),
  route: z.string().optional(),
  owns: z.array(path).min(1),
  exports: z.array(z.object({ file: path, symbol: z.string().min(1) })).optional(),
  reads: z.array(z.string()).default([]),
  brief: z.string().min(1),
  estOutputTokens: z.number().int().min(0),
  dependsOn: z.array(z.string()).optional(),
  probes: z.array(probeSchema).default([]),
});

export const workPlanSchema = z.object({
  version: z.literal(1),
  lane: z.enum(['web', 'mobile', 'dual-web', 'dual-mobile']),
  summary: z.array(z.string()).default([]),
  design: z.object({ direction: z.string(), tokensFile: z.string(), designDoc: z.string() }),
  foundation: z.object({
    owns: z.array(path),
    tasks: z.array(z.string()).default([]),
    sharedComponents: z.array(z.object({ file: path, exports: z.array(z.string()) })).default([]),
    deps: z.array(z.string()).default([]),
  }),
  contract: z
    .object({
      entities: z.array(z.object({ name: z.string().min(1), fields: z.record(z.string(), z.string()) })),
      apiContractPath: z.string().optional(),
    })
    .optional(),
  units: z.array(unitSchema),
  integration: z.object({ owns: z.array(path).default([]), checks: z.array(z.string()).default([]) }),
});

export type Probe = z.infer<typeof probeSchema>;
export type Unit = z.infer<typeof unitSchema>;
export type WorkPlan = z.infer<typeof workPlanSchema>;

/** Zod parse with model-visible messages (`units[2].owns: ...`). */
export function parsePlan(value: unknown): { plan: WorkPlan } | { errors: string[] } {
  const result = workPlanSchema.safeParse(value);
  if (result.success) return { plan: result.data };
  return {
    errors: result.error.issues.slice(0, 10).map((issue) => {
      const where = issue.path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${String(p)}`)).join('').replace(/^\./, '');
      return `${where || 'plan'}: ${issue.message}`;
    }),
  };
}
