// No reasoning block may reach `thread_messages`, and a reversed unbootable
// latch may only touch rows that carry it.
//
// Both are repository-level guarantees, so both are tested against a mocked pg
// Pool — the point is the SQL and the argument that reaches it, not a live
// database.
//
// The insertMessage guarantee is deliberately made at the repository rather than
// only at the producing call site: run 2d464e3b's leak came from ONE producer
// (the post-generation summary), but this INSERT is the only way any text
// becomes a message row, so it is the only place the property "no persisted
// message contains a scratchpad" can actually be enforced.

import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';

import { ProjectsRepository } from './project.repository.js';

const PROJECT = 'd06369fa';

interface SqlCall {
  sql: string;
  params: unknown[];
}

/** A pg Pool stub that records the SQL and parameters it was handed. */
function makeRepo(rowCount = 1): { repo: ProjectsRepository; calls: SqlCall[] } {
  const calls: SqlCall[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return {
      rows: [
        { id: 'm1', project_id: PROJECT, role: 'assistant', content: '', created_at: new Date() },
      ],
      rowCount,
    };
  });
  return { repo: new ProjectsRepository({ query } as unknown as Pool), calls };
}

/** The `content` parameter as it reached the SQL. */
function insertedContent(calls: SqlCall[]): string {
  return calls[0]?.params[2] as string;
}

describe('insertMessage — reasoning is stripped before it is persisted', () => {
  it('strips a balanced think block from an assistant message', async () => {
    const { repo, calls } = makeRepo();
    await repo.insertMessage({
      projectId: PROJECT,
      role: 'assistant',
      content: "<think>Okay, I've got this! The user wants…</think>Your app is ready!",
      streamEvents: [],
      generationId: 'g1',
    });
    expect(insertedContent(calls)).toBe('Your app is ready!');
  });

  // The exact production shape: unterminated opener from a budget-truncated
  // completion.
  it('strips an unterminated think block', async () => {
    const { repo, calls } = makeRepo();
    await repo.insertMessage({
      projectId: PROJECT,
      role: 'assistant',
      content: "Your app is ready!\n<think>Okay, I've got this! Fantastic news, Str",
      streamEvents: [],
      generationId: 'g1',
    });
    expect(insertedContent(calls)).toBe('Your app is ready!');
  });

  // Stripping must never blank a message: if the whole thing was reasoning we
  // would rather persist the original than an empty bubble, because an empty
  // bubble is indistinguishable from a bug elsewhere.
  it('keeps the original when stripping would empty the message', async () => {
    const { repo, calls } = makeRepo();
    const raw = '<think>only ever thinking';
    await repo.insertMessage({
      projectId: PROJECT,
      role: 'assistant',
      content: raw,
      streamEvents: [],
      generationId: 'g1',
    });
    expect(insertedContent(calls)).toBe(raw);
  });

  it('leaves an ordinary assistant message byte-identical', async () => {
    const { repo, calls } = makeRepo();
    const clean = 'Your app is ready! Add an entry and it shows up on the calendar.';
    await repo.insertMessage({
      projectId: PROJECT,
      role: 'assistant',
      content: clean,
      streamEvents: [],
      generationId: 'g1',
    });
    expect(insertedContent(calls)).toBe(clean);
  });

  // A human's own words are never rewritten by the persistence layer.
  it('does NOT touch a user message that happens to contain the tag', async () => {
    const { repo, calls } = makeRepo();
    const typed = 'make the button say <think> as a joke';
    await repo.insertMessage({
      projectId: PROJECT,
      role: 'user',
      content: typed,
      streamEvents: [],
      generationId: 'g1',
    });
    expect(insertedContent(calls)).toBe(typed);
  });
});

describe('clearUnbootableTermination — the latch reversal is guarded in SQL', () => {
  it('matches only rows still carrying the unbootable reason', async () => {
    const { repo, calls } = makeRepo(1);
    await expect(repo.clearUnbootableTermination(PROJECT)).resolves.toBe(true);

    const sql = calls[0]?.sql ?? '';
    expect(sql).toMatch(/UPDATE workspaces/);
    expect(sql).toMatch(/termination_reason = 'workspace_not_bootable_generation_failed'/);
    expect(sql).toMatch(/status = 'ready'/);
    expect(calls[0]?.params).toEqual([PROJECT]);
  });

  it('reports false when the row carried some other verdict', async () => {
    const { repo } = makeRepo(0);
    await expect(repo.clearUnbootableTermination(PROJECT)).resolves.toBe(false);
  });
});
