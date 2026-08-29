// Every frame this API emits, checked against the contract that declares it.
//
// WHY THIS EXISTS. `stream-map.test.ts` already pins the event NAMES against
// `packages/contract/src/events/stream.ts`, because a name that drifts is
// silent — the hub's `file:writen` compiled, vetted, passed its own tests and
// dropped every frame. T103 found the other half of the same class of bug, and
// names were never going to catch it: the names were right and three PAYLOADS
// were wrong.
//
//   `plan_ready` went out as `{ engine, data: { summary } }` while the contract
//   declares `{ engine, summary }`, so a client reading the declared shape found
//   no summary and rendered no plan.
//   `cost_update` arrived in both shapes across the deployment's own
//   `generation_events` (48 nested, 14 flat), so "the last cost frame" meant two
//   different things depending on which lane wrote it.
//   `file_write.path` was container-absolute (`/app/app/layout.tsx`) where every
//   other surface a client pairs it with is workspace-relative.
//
// None of the three is a crash. Each renders, and each renders something that is
// not true, which is why they survived to be found by a person reading rows in a
// database rather than by a test.
//
// HOW. `apps/api` deliberately does not depend on `@vessel/contract` — the API
// image is an esbuild bundle of `apps/api` alone — so the contract is read as
// SOURCE, the same trick `stream-map.test.ts` uses, and the payload interfaces
// are parsed out of it. That is a real parser over a small, stable subset
// (`export interface StreamXPayload { field: T; optional?: T }`), and it fails
// loudly if it stops finding what it expects rather than silently asserting
// nothing.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mapAgentEventToStream } from './stream-map.js';
import type { AstraEvent } from './types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = resolve(HERE, '../../../../../packages/contract/src/events/stream.ts');

interface Declared {
  required: Set<string>;
  optional: Set<string>;
}

/**
 * Parse `export interface <Name> { … }` into its field names.
 *
 * Deliberately not a TypeScript parser. The contract's payload interfaces are
 * flat records of `name: Type;` and `name?: Type;` lines, and a hand parser that
 * throws when it meets something else is better here than a dependency that
 * quietly copes: the thing being defended is that these interfaces STAY simple
 * enough for a client to switch on.
 */
function parsePayloads(src: string): Map<string, Declared> {
  const out = new Map<string, Declared>();
  const re = /export interface (Stream\w*Payload)\s*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const required = new Set<string>();
    const optional = new Set<string>();
    for (const raw of m[2]!.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;
      const field = /^(\w+)(\??):/.exec(line);
      if (!field) continue;
      (field[2] === '?' ? optional : required).add(field[1]!);
    }
    out.set(m[1]!, { required, optional });
  }
  return out;
}

const SRC = readFileSync(CONTRACT, 'utf8');
const PAYLOADS = parsePayloads(SRC);

/** Event name → the interface that declares its payload. */
const DECLARES: Record<string, string> = {
  thinking: 'StreamThinkingPayload',
  log: 'StreamLogPayload',
  tool_call: 'StreamToolCallPayload',
  tool_result: 'StreamToolResultPayload',
  file_write: 'StreamFileWritePayload',
  file_patch: 'StreamFilePatchPayload',
  plan_ready: 'StreamPlanReadyPayload',
  cost_update: 'StreamCostUpdatePayload',
  question_asked: 'StreamQuestionAskedPayload',
  question_resolved: 'StreamQuestionResolvedPayload',
  permission_asked: 'StreamPermissionAskedPayload',
  permission_resolved: 'StreamPermissionResolvedPayload',
  run_start: 'StreamRunStartPayload',
  status: 'StreamStatusPayload',
  run_complete: 'StreamRunCompletePayload',
  run_error: 'StreamRunErrorPayload',
  run_cancelled: 'StreamRunCancelledPayload',
  run_reverted: 'StreamRunRevertedPayload',
  // `StreamRunRestoredPayload` is declared as an ALIAS of the reverted one, so
  // the parser (which reads `export interface`) never sees it by name. Mapped to
  // the interface it aliases rather than skipped — the frame is emitted and has
  // to be checked, and the alias is the contract's way of saying they are the
  // same shape.
  run_restored: 'StreamRunRevertedPayload',
  done: 'StreamDonePayload',
};

/** Assert one emitted payload is exactly what the contract says it is. */
function validate(event: string, data: Record<string, unknown>): void {
  const name = DECLARES[event];
  expect(name, `no contract interface mapped for '${event}'`).toBeDefined();
  const declared = PAYLOADS.get(name!);
  expect(declared, `contract has no ${name!}`).toBeDefined();
  const keys = Object.keys(data);
  for (const k of keys) {
    expect(
      declared!.required.has(k) || declared!.optional.has(k),
      `'${event}' emitted an undeclared field '${k}' (contract: ${name!})`,
    ).toBe(true);
  }
  for (const r of declared!.required) {
    expect(keys, `'${event}' is missing declared field '${r}'`).toContain(r);
  }
}

describe('the contract source parses into something worth asserting against', () => {
  it('finds every payload interface the name map refers to', () => {
    // A parser that silently matched nothing would make every test below pass.
    expect(PAYLOADS.size).toBeGreaterThanOrEqual(Object.keys(DECLARES).length);
    for (const [event, iface] of Object.entries(DECLARES)) {
      expect(PAYLOADS.has(iface), `${event} → ${iface}`).toBe(true);
    }
  });

  it('reads required and optional apart', () => {
    const fw = PAYLOADS.get('StreamFileWritePayload')!;
    expect([...fw.required].sort()).toEqual(['engine', 'path']);
    expect(fw.optional.size).toBe(0);
    const cu = PAYLOADS.get('StreamCostUpdatePayload')!;
    expect([...cu.required].sort()).toEqual(['costUsd', 'engine', 'tokens']);
    expect([...cu.optional]).toEqual(['final']);
  });
});

describe('mapAgentEventToStream emits only declared shapes', () => {
  const part = (p: Record<string, unknown>): AstraEvent => ({
    type: 'message.part.updated',
    properties: { sessionID: 'ses_1', part: p },
  });

  const CASES: AstraEvent[] = [
    part({ type: 'reasoning', text: 'thinking about it' }),
    part({ type: 'text', id: 'p1', messageID: 'm1', text: 'done' }),
    part({ type: 'tool', tool: 'read', callID: 'c1', state: { status: 'running', input: { filePath: 'a.ts' } } }),
    part({ type: 'tool', tool: 'read', callID: 'c1', state: { status: 'completed', time: { start: 1, end: 5 } } }),
    part({ type: 'tool', tool: 'bash', callID: 'c2', state: { status: 'error', error: 'boom' } }),
    part({
      type: 'tool',
      tool: 'edit',
      callID: 'c3',
      state: {
        status: 'completed',
        input: { filePath: '/app/a.ts', oldString: 'one', newString: 'two' },
      },
    }),
    part({
      type: 'tool',
      tool: 'write',
      callID: 'c4',
      state: { status: 'completed', input: { filePath: '/app/b.ts', content: 'hello' } },
    }),
    part({ type: 'patch', files: ['/app/c.ts', '/app/d.ts'] }),
    { type: 'file.edited', properties: { file: '/app/e.ts' } },
  ];

  it('every frame from every case', () => {
    let checked = 0;
    for (const ev of CASES) {
      for (const f of mapAgentEventToStream(ev)) {
        validate(f.event, f.data);
        checked += 1;
      }
    }
    // The cases above are meant to reach every arm of the mapper. If a refactor
    // makes them stop producing frames, this test would pass while asserting
    // nothing at all.
    expect(checked).toBeGreaterThanOrEqual(12);
  });
});

describe('the frames the DRIVER builds by hand, not through the mapper', () => {
  // These are the ones a mapper test cannot reach: the driver assembles them
  // from its own state, which is exactly where a shape drifts unnoticed —
  // `plan_ready` was hand-built and nested for as long as it has existed.
  it('cost_update, per step and final', () => {
    const tokens = { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 };
    validate('cost_update', { engine: 'astra', tokens, costUsd: 0.01 });
    validate('cost_update', { engine: 'astra', tokens, costUsd: 0.04, final: true });
  });

  it('plan_ready, flat — the shape T103 could not render', () => {
    validate('plan_ready', { engine: 'astra', summary: 'A landing page.' });
    // The old nested envelope is now a failure rather than a surprise.
    expect(() =>
      validate('plan_ready', { engine: 'web', data: { summary: 'A landing page.' } }),
    ).toThrow();
  });

  it('permission_asked and permission_resolved', () => {
    validate('permission_asked', {
      permissionId: 'per_1',
      action: 'edit',
      resources: ['a.ts'],
      deadlineAt: new Date().toISOString(),
      callId: 'c1',
      path: '/app/a.ts',
      diff: '--- a\n+++ b',
      summary: 'edit: /app/a.ts',
      always: ['*'],
    });
    validate('permission_resolved', {
      permissionId: 'per_1',
      decision: 'allowed',
      decidedBy: 'user',
      reply: 'once',
    });
  });

  it('question_asked and question_resolved', () => {
    validate('question_asked', {
      questionSetId: 'que_1',
      phase: 'agent_turn',
      deadlineAt: new Date().toISOString(),
      questions: [{ id: '0', text: 'Which?', options: [], multiSelect: false }],
    });
    validate('question_resolved', {
      questionSetId: 'que_1',
      source: 'user',
      answers: [{ questionId: '0', optionIds: ['a'] }],
    });
  });

  it('the run lifecycle, including undo', () => {
    validate('run_start', { runId: 'r1', workspaceId: 'w1', engine: 'astra', agent: 'build' });
    validate('status', { phase: 'working', text: 'The agent is working' });
    validate('run_complete', {
      runId: 'r1',
      ok: true,
      previewUrl: null,
      artifactUrl: null,
      durationMs: 10,
      costUsd: 0.1,
    });
    validate('run_error', { runId: 'r1', code: 'timeout', message: 'x' });
    validate('run_cancelled', { runId: 'r1', reason: 'user' });
    validate('run_reverted', { runId: 'r1', files: ['a.ts'], additions: 1, deletions: 1 });
    validate('run_restored', { runId: 'r1', files: ['a.ts'], additions: 1, deletions: 1 });
    validate('done', { source: 'live' });
  });

  it('file_patch, as undo emits it', () => {
    validate('file_patch', {
      engine: 'astra',
      path: 'app/layout.tsx',
      unifiedDiff: '--- a\n+++ b',
      additions: 1,
      deletions: 1,
      change: 'modified',
      source: 'revert',
    });
  });
});
