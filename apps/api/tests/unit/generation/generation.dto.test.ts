// Unit tests for generation DTO schemas
// Validates TypeBox schema shapes for the generation service contracts.

import { describe, it, expect } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  PlanBodySchema,
  StreamBodySchema,
  ResumeBodySchema,
  RefineBodySchema,
} from '../../../src/services/generation/types/generation.dto.js';

// ── PlanBodySchema ─────────────────────────────────────────────────────────────

describe('PlanBodySchema', () => {
  it('accepts a minimal valid body', () => {
    expect(Value.Check(PlanBodySchema, { prompt: 'Build me a SaaS invoicing app' })).toBe(true);
  });

  it('rejects when prompt is absent', () => {
    expect(Value.Check(PlanBodySchema, {})).toBe(false);
  });

  it('rejects when prompt is shorter than 10 characters', () => {
    expect(Value.Check(PlanBodySchema, { prompt: 'short' })).toBe(false);
  });

  it('rejects when prompt exceeds 50 000 characters', () => {
    expect(Value.Check(PlanBodySchema, { prompt: 'a'.repeat(50_001) })).toBe(false);
  });

  it('accepts stream: false', () => {
    expect(Value.Check(PlanBodySchema, { prompt: 'Build me a SaaS invoicing app', stream: false })).toBe(true);
  });

  it('rejects stream: true (literal false only)', () => {
    expect(Value.Check(PlanBodySchema, { prompt: 'Build me a SaaS invoicing app', stream: true })).toBe(false);
  });

  it('accepts optional tech_preferences', () => {
    const body = {
      prompt: 'Build me a SaaS invoicing app',
      tech_preferences: { backend_language: 'python', frontend_framework: 'react' },
    };
    expect(Value.Check(PlanBodySchema, body)).toBe(true);
  });
});

// ── StreamBodySchema ───────────────────────────────────────────────────────────

describe('StreamBodySchema', () => {
  it('accepts a body with just a prompt', () => {
    expect(Value.Check(StreamBodySchema, { prompt: 'Build me a SaaS invoicing app' })).toBe(true);
  });

  it('accepts an optional project_id (new field)', () => {
    const body = {
      prompt: 'Build me a SaaS invoicing app',
      project_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    };
    expect(Value.Check(StreamBodySchema, body)).toBe(true);
  });

  it('accepts project_id: null', () => {
    const body = {
      prompt: 'Build me a SaaS invoicing app',
      project_id: null,
    };
    expect(Value.Check(StreamBodySchema, body)).toBe(true);
  });

  it('accepts body without project_id — field is fully optional', () => {
    expect(Value.Check(StreamBodySchema, { prompt: 'Build me a SaaS invoicing app' })).toBe(true);
  });

  it('rejects when prompt is absent', () => {
    expect(Value.Check(StreamBodySchema, { project_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' })).toBe(false);
  });

  it('rejects when prompt is too short', () => {
    expect(Value.Check(StreamBodySchema, { prompt: 'tiny' })).toBe(false);
  });

  it('rejects when project_id is an empty string', () => {
    const body = {
      prompt: 'Build me a SaaS invoicing app',
      project_id: '',
    };
    expect(Value.Check(StreamBodySchema, body)).toBe(false);
  });

  it('accepts optional tech_preferences alongside project_id', () => {
    const body = {
      prompt: 'Build me a SaaS invoicing app',
      project_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      tech_preferences: { database: 'postgresql' },
    };
    expect(Value.Check(StreamBodySchema, body)).toBe(true);
  });
});

// ── ResumeBodySchema ───────────────────────────────────────────────────────────

describe('ResumeBodySchema', () => {
  it('accepts a valid project_id', () => {
    expect(Value.Check(ResumeBodySchema, { project_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' })).toBe(true);
  });

  it('rejects when project_id is absent', () => {
    expect(Value.Check(ResumeBodySchema, {})).toBe(false);
  });

  it('rejects when project_id is an empty string', () => {
    expect(Value.Check(ResumeBodySchema, { project_id: '' })).toBe(false);
  });

  it('rejects when project_id is not a string', () => {
    expect(Value.Check(ResumeBodySchema, { project_id: 12345 })).toBe(false);
  });

  // Wave-2 security audit: this contract was DELIBERATELY narrowed. A non-UUID
  // project_id used to validate here, then raised Postgres 22P02 downstream,
  // which the pre-flight balance check swallowed by failing open — yielding a
  // free, unbilled generation. project_id must now be a UUID.
  it('rejects a non-UUID project_id', () => {
    expect(Value.Check(ResumeBodySchema, { project_id: 'a' })).toBe(false);
    expect(Value.Check(ResumeBodySchema, { project_id: 'proj-abc-123' })).toBe(false);
  });
});

// ── RefineBodySchema ───────────────────────────────────────────────────────────

describe('RefineBodySchema', () => {
  it('accepts a valid refine body', () => {
    const body = {
      project_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      feedback: 'Make the navbar sticky',
      blueprint: { name: 'My App' },
      previous_results: { backend: {} },
    };
    expect(Value.Check(RefineBodySchema, body)).toBe(true);
  });

  it('rejects when project_id is absent', () => {
    const body = {
      feedback: 'Make the navbar sticky',
      blueprint: {},
      previous_results: {},
    };
    expect(Value.Check(RefineBodySchema, body)).toBe(false);
  });

  it('rejects when feedback is absent', () => {
    const body = {
      project_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      blueprint: {},
      previous_results: {},
    };
    expect(Value.Check(RefineBodySchema, body)).toBe(false);
  });

  it('rejects when feedback is empty string', () => {
    const body = {
      project_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      feedback: '',
      blueprint: {},
      previous_results: {},
    };
    expect(Value.Check(RefineBodySchema, body)).toBe(false);
  });
});
