import { z } from 'zod';
import type { JsonSchema, ToolContext, ToolDefinition, ToolResult } from './types.js';

/**
 * Tool input schemas. The JSON schema the model receives is built here by hand from small field builders because
 * the wire form is part of the contract: property order, `$schema`, and Effect's integer quirks
 * (`minimum`/`maximum` pinned to the safe-integer range) must match the old harness byte for byte. zod validates.
 */

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const MIN_SAFE = Number.MIN_SAFE_INTEGER;
export const SCHEMA_URI = 'https://json-schema.org/draft/2020-12/schema';

export interface Field {
  zod: z.ZodType;
  json: JsonSchema;
  optional: boolean;
  /** what the type is called in validation errors */
  label: string;
  /** extra checks reported before the generic zod message (integer ranges) */
  int?: { min: number; exclusive: boolean };
  /** nested object fields for array items (todowrite) */
  item?: Record<string, Field>;
}

const described = (json: JsonSchema, description: string | undefined): JsonSchema =>
  description === undefined ? json : { ...json, description };

export const str = (description?: string): Field => ({
  zod: z.string(),
  json: described({ type: 'string' }, description),
  optional: false,
  label: 'string',
});

export const optStr = (description?: string): Field => ({ ...str(description), zod: z.string(), optional: true });

export const optBool = (description?: string): Field => ({
  zod: z.boolean(),
  json: described({ type: 'boolean' }, description),
  optional: true,
  label: 'boolean',
});

export const optNum = (description?: string): Field => ({
  zod: z.number(),
  json: described({ type: 'number' }, description),
  optional: true,
  label: 'number',
});

/** `Schema.Int.check(isGreaterThanOrEqualTo(0))` as the old harness rendered it. */
export const optNonNegativeInt = (description?: string): Field => ({
  zod: z.number().int().min(0),
  json: described({ minimum: 0, type: 'integer', maximum: MAX_SAFE }, description),
  optional: true,
  label: 'number',
  int: { min: 0, exclusive: false },
});

/** `Schema.Int.check(isGreaterThan(0))`. */
export const optPositiveInt = (description?: string): Field => ({
  zod: z.number().int().gt(0),
  json: described({ minimum: MIN_SAFE, exclusiveMinimum: 0, type: 'integer', maximum: MAX_SAFE }, description),
  optional: true,
  label: 'number',
  int: { min: 0, exclusive: true },
});

export const optEnum = (values: [string, ...string[]], description?: string): Field => ({
  zod: z.enum(values),
  json: described({ type: 'string', enum: values }, description),
  optional: true,
  label: values.map((v) => JSON.stringify(v)).join(' | '),
});

export const objectArray = (item: Record<string, Field>, description?: string): Field => ({
  zod: z.array(z.object(Object.fromEntries(Object.entries(item).map(([k, f]) => [k, f.optional ? f.zod.optional() : f.zod])))),
  json: described(
    { type: 'array', items: { type: 'object', properties: jsonProperties(item), required: requiredKeys(item) } },
    description,
  ),
  optional: false,
  label: 'array',
  item,
});

function jsonProperties(shape: Record<string, Field>): Record<string, JsonSchema> {
  return Object.fromEntries(Object.entries(shape).map(([k, f]) => [k, f.json]));
}

function requiredKeys(shape: Record<string, Field>): string[] {
  return Object.entries(shape)
    .filter(([, f]) => !f.optional)
    .map(([k]) => k);
}

/** Raised for arguments that fail validation. The text is model-visible. */
export class InvalidArgumentsError extends Error {
  constructor(
    readonly tool: string,
    readonly detail: string,
  ) {
    super(
      `The ${tool} tool was called with invalid arguments: ${detail}.\nPlease rewrite the input so it satisfies the expected schema.`,
    );
    this.name = 'ToolInvalidArgumentsError';
  }
}

function show(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const at = (path: (string | number)[]): string =>
  path.length === 0 ? '' : `\n  at ${path.map((p) => `[${typeof p === 'number' ? p : JSON.stringify(p)}]`).join('')}`;

/** First validation problem, worded like the old harness (Effect Schema) did. `undefined` when valid. */
function firstProblem(shape: Record<string, Field>, input: Record<string, unknown>, path: (string | number)[]): string | undefined {
  for (const [key, field] of Object.entries(shape)) {
    const value = input[key];
    const here = [...path, key];
    if (value === undefined) {
      if (field.optional) continue;
      return `Missing key${at(here)}`;
    }
    if (field.item) {
      if (!Array.isArray(value)) return `Expected array, got ${show(value)}${at(here)}`;
      for (let i = 0; i < value.length; i++) {
        const row: unknown = value[i];
        if (typeof row !== 'object' || row === null || Array.isArray(row)) {
          return `Expected object, got ${show(row)}${at([...here, i])}`;
        }
        const problem = firstProblem(field.item, row as Record<string, unknown>, [...here, i]);
        if (problem) return problem;
      }
      continue;
    }
    if (field.zod.safeParse(value).success) continue;
    const suffix = field.optional ? ' | undefined' : '';
    if (field.int) {
      if (typeof value !== 'number') return `Expected number${suffix}, got ${show(value)}${at(here)}`;
      if (!Number.isInteger(value)) return `Expected an integer, got ${show(value)}${at(here)}`;
      return `Expected a value greater than${field.int.exclusive ? '' : ' or equal to'} ${field.int.min}, got ${show(value)}${at(here)}`;
    }
    return `Expected ${field.label}${suffix}, got ${show(value)}${at(here)}`;
  }
  return undefined;
}

export interface Params<A> {
  jsonSchema: JsonSchema;
  /** returns the parsed arguments (unknown keys dropped) or throws InvalidArgumentsError */
  parse(tool: string, raw: unknown): A;
}

export function defineParams<A>(shape: Record<string, Field>): Params<A> {
  const zodShape = Object.fromEntries(Object.entries(shape).map(([k, f]) => [k, f.optional ? f.zod.optional() : f.zod]));
  const validator = z.object(zodShape);
  const jsonSchema: JsonSchema = {
    $schema: SCHEMA_URI,
    type: 'object',
    properties: jsonProperties(shape),
    required: requiredKeys(shape),
  };
  return {
    jsonSchema,
    parse(tool, raw) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new InvalidArgumentsError(tool, `SchemaError(Expected object, got ${show(raw)})`);
      }
      const problem = firstProblem(shape, raw as Record<string, unknown>, []);
      if (problem) throw new InvalidArgumentsError(tool, `SchemaError(${problem})`);
      const parsed = validator.safeParse(raw);
      if (!parsed.success) throw new InvalidArgumentsError(tool, `SchemaError(${parsed.error.message})`);
      return parsed.data as A;
    },
  };
}

export interface ToolSpec<A> {
  id: string;
  description: string;
  params: Params<A>;
  execute(args: A, ctx: ToolContext): Promise<ToolResult>;
}

export function defineTool<A>(spec: ToolSpec<A>): ToolDefinition {
  return {
    id: spec.id,
    description: spec.description,
    jsonSchema: spec.params.jsonSchema,
    run: async (raw, ctx) => spec.execute(spec.params.parse(spec.id, raw), ctx),
  };
}
