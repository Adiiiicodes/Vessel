// Regression tests for CRITICAL (wave-2 security audit): a malformed
// `project_id` bought a free generation.
//
// THE BUG: `project_id` was `Type.String({ minLength: 1 })`, so `"x"` validated.
// It flowed into `getProjectHistoricalAvgCostCents()` → `WHERE project_id = $1`
// against a UUID column → Postgres 22P02. The pre-flight balance check caught
// ALL errors and failed OPEN (`allowed: true, estimated_credits: 0`), so the
// generation ran unbilled. The post-generation deduction then hit the same
// 22P02 inside its transaction, rolled the debit back, and only logged. Net:
// a deterministic, repeatable, unmetered generation.
//
// These tests assert the schema-level half of the fix. A `pattern` is used
// rather than `format: 'uuid'` so enforcement does not depend on `ajv-formats`
// being registered.

import { describe, it, expect } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  StreamBodySchema,
  ResumeBodySchema,
  RefineBodySchema,
  ProjectIdSchema,
} from './generation.dto.js';

// TypeBox's own validator is used rather than Ajv: it is a direct dependency,
// and it enforces `pattern` with no format-plugin registration — which is
// exactly the property that makes `pattern` the right choice over
// `format: 'uuid'` for this constraint.
const check = (schema: Parameters<typeof Value.Check>[0], data: unknown): boolean =>
  Value.Check(schema, data);

const VALID_UUID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';

describe('ProjectIdSchema', () => {
  const validate = (v: unknown): boolean => check(ProjectIdSchema, v);

  it('accepts a well-formed UUID', () => {
    expect(validate(VALID_UUID)).toBe(true);
  });

  it.each([
    ['the original exploit string', 'x'],
    ['empty string', ''],
    ['a UUID with a trailing character', `${VALID_UUID}z`],
    ['a UUID with a leading character', `z${VALID_UUID}`],
    ['SQL-ish text', "'; DROP TABLE projects; --"],
    ['wrong segment lengths', '3f2504e0-4f89-11d3-9a0c-0305e82c330'],
    ['non-hex characters', '3f2504e0-4f89-11d3-9a0c-0305e82c33zz'],
  ])('rejects %s', (_label, value) => {
    expect(validate(value)).toBe(false);
  });
});

describe('StreamBodySchema.project_id', () => {
  const validate = (v: unknown): boolean => check(StreamBodySchema, v);
  const base = { prompt: 'build me a landing page please' };

  it('rejects the malformed project_id that produced a free generation', () => {
    expect(validate({ ...base, project_id: 'x' })).toBe(false);
  });

  it('accepts a well-formed UUID', () => {
    expect(validate({ ...base, project_id: VALID_UUID })).toBe(true);
  });

  // project_id stays optional+nullable: the FIRST generation of a project has
  // no id yet. Narrowing must not break that path.
  it('still accepts an absent project_id (first generation)', () => {
    expect(validate(base)).toBe(true);
  });

  it('still accepts a null project_id (first generation)', () => {
    expect(validate({ ...base, project_id: null })).toBe(true);
  });
});

describe('ResumeBodySchema / RefineBodySchema project_id', () => {
  const validateResume = (v: unknown): boolean => check(ResumeBodySchema, v);
  const validateRefine = (v: unknown): boolean => check(RefineBodySchema, v);

  it('resume rejects a malformed project_id', () => {
    expect(validateResume({ project_id: 'x' })).toBe(false);
  });

  it('resume accepts a well-formed UUID', () => {
    expect(validateResume({ project_id: VALID_UUID })).toBe(true);
  });

  it('refine rejects a malformed project_id', () => {
    expect(validateRefine({ project_id: 'x', prompt: 'make the header blue' })).toBe(false);
  });
});
