// The contract translation, event by event.
//
// `event-map.test.ts`'s subject is the ENGINE vocabulary; this one's is
// `packages/contract/src/events/stream.ts`. They are tested separately because
// they are two wires with two clients, and a change that is correct on one is
// routinely wrong on the other.

import { describe, it, expect } from 'vitest';

// T099: a completed write now yields a third frame carrying WHAT changed.
describe('file_patch rides alongside file_write', () => {
  const editPart = (over: Record<string, unknown> = {}): AstraEvent => ({
    type: 'message.part.updated',
    properties: {
      sessionID: 'ses_1',
      part: {
        type: 'tool',
        tool: 'edit',
        callID: 'call_edit',
        state: {
          status: 'completed',
          input: {
            filePath: '/app/app/layout.tsx',
            oldString: 'Fieldnote',
            newString: 'Built with Vessel',
          },
          ...over,
        },
      },
    },
  });

  it('emits tool_result, file_write and file_patch, in that order', () => {
    const names = mapAgentEventToStream(editPart()).map((f) => f.event);
    expect(names).toEqual(['tool_result', 'file_write', 'file_patch']);
  });

  it('keeps file_write to its two declared fields — the panel reading it is another task s', () => {
    const write = mapAgentEventToStream(editPart()).find((f) => f.event === 'file_write');
    expect(write?.data).toEqual({ engine: 'astra', path: 'app/layout.tsx' });
  });

  it('reports the path as the WORKSPACE sees it, not as the container does', () => {
    // opencode says `/app/app/layout.tsx` because that is what it opened. The
    // file API, the editor's tab ids and the agent's own session diff all use
    // `app/layout.tsx`, so a panel receiving the container form had to strip
    // `/app/` itself — and the two halves of an undo disagreed about what a
    // file was called, because a revert's paths come from the session diff.
    const frames = mapAgentEventToStream(editPart());
    expect(frames.find((f) => f.event === 'file_write')?.data['path']).toBe('app/layout.tsx');
    expect(frames.find((f) => f.event === 'file_patch')?.data['path']).toBe('app/layout.tsx');
  });

  it('leaves a path OUTSIDE the worktree absolute, because it is not in the workspace', () => {
    const ev: AstraEvent = {
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses_1',
        part: {
          type: 'tool',
          tool: 'write',
          callID: 'c1',
          state: { status: 'completed', input: { filePath: '/tmp/scratch.txt', content: 'x' } },
        },
      },
    };
    expect(
      mapAgentEventToStream(ev).find((f) => f.event === 'file_write')?.data['path'],
    ).toBe('/tmp/scratch.txt');
  });

  it('carries the old and new content and pairs with the tool call', () => {
    const patch = mapAgentEventToStream(editPart()).find((f) => f.event === 'file_patch');
    expect(patch?.data).toMatchObject({
      engine: 'astra',
      path: 'app/layout.tsx',
      oldContent: 'Fieldnote',
      newContent: 'Built with Vessel',
      callId: 'call_edit',
      source: 'tool',
      change: 'modified',
    });
    expect(String(patch?.data['unifiedDiff'])).toContain('+Built with Vessel');
  });

  it('still emits file_write when the patch cannot be rebuilt', () => {
    // A `patch` tool applies edits against content we never saw. The file has
    // still changed, and a missing patch must not cost the refresh.
    const ev: AstraEvent = {
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses_1',
        part: {
          type: 'tool',
          tool: 'patch',
          callID: 'c1',
          state: { status: 'completed', input: { filePath: 'a.ts' } },
        },
      },
    };
    const names = mapAgentEventToStream(ev).map((f) => f.event);
    expect(names).toEqual(['tool_result', 'file_write']);
  });

  it('emits neither for a FAILED write', () => {
    const ev = editPart({ status: 'error', error: 'nope' });
    const names = mapAgentEventToStream(ev).map((f) => f.event);
    expect(names).toEqual(['tool_result']);
  });
});
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mapAgentEventToStream,
  summariseToolInput,
  MAX_TOOL_INPUT_VALUE_CHARS,
  STREAM_THINKING,
  STREAM_LOG,
  STREAM_TOOL_CALL,
  STREAM_TOOL_RESULT,
  STREAM_FILE_WRITE,
  STREAM_COST_UPDATE,
  STREAM_RUN_START,
  STREAM_STATUS,
  STREAM_RUN_COMPLETE,
  STREAM_RUN_ERROR,
  STREAM_RUN_CANCELLED,
  STREAM_DONE,
  STREAM_PLAN_READY,
} from './stream-map.js';
import type { AstraEvent } from './types.js';

const part = (p: Record<string, unknown>): AstraEvent => ({
  type: 'message.part.updated',
  properties: { sessionID: 'ses_1', part: p },
});

describe('mapAgentEventToStream', () => {
  it('gives reasoning its own event instead of burying it in agent_progress', () => {
    const out = mapAgentEventToStream(part({ type: 'reasoning', text: 'let me think' }));
    expect(out).toEqual([
      { event: STREAM_THINKING, data: { engine: 'astra', text: 'let me think' } },
    ]);
  });

  it('drops empty reasoning and empty prose rather than sending blank frames', () => {
    expect(mapAgentEventToStream(part({ type: 'reasoning', text: '' }))).toEqual([]);
    expect(mapAgentEventToStream(part({ type: 'text', text: '' }))).toEqual([]);
  });

  it('maps assistant prose to log', () => {
    const out = mapAgentEventToStream(part({ type: 'text', text: 'Added a footer.' }));
    expect(out[0]?.event).toBe(STREAM_LOG);
    expect(out[0]?.data['text']).toBe('Added a footer.');
  });

  it('carries callID, so two concurrent tools can be told apart', () => {
    // The engine vocabulary has no correlation id at all — its two `tool_call`
    // frames are paired by tool name and arrival order, which breaks the moment
    // a model batches two reads.
    const out = mapAgentEventToStream(
      part({
        type: 'tool',
        tool: 'read',
        callID: 'call_7',
        state: { status: 'running', input: { filePath: 'app/page.tsx' } },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.event).toBe(STREAM_TOOL_CALL);
    expect(out[0]?.data).toMatchObject({
      callId: 'call_7',
      name: 'read',
      status: 'running',
      input: { filePath: 'app/page.tsx' },
    });
  });

  it('makes a FINISHED tool a result, not a second call', () => {
    const out = mapAgentEventToStream(
      part({
        type: 'tool',
        tool: 'read',
        callID: 'call_7',
        state: { status: 'completed', input: {}, output: 'x', time: { start: 1000, end: 1750 } },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.event).toBe(STREAM_TOOL_RESULT);
    expect(out[0]?.data).toMatchObject({ callId: 'call_7', status: 'completed', durationMs: 750 });
  });

  it('reports a failed tool with its error text', () => {
    const out = mapAgentEventToStream(
      part({
        type: 'tool',
        tool: 'bash',
        callID: 'call_9',
        state: { status: 'error', input: {}, error: 'Tool execution aborted', time: { start: 1, end: 2 } },
      }),
    );
    expect(out[0]?.event).toBe(STREAM_TOOL_RESULT);
    expect(out[0]?.data).toMatchObject({ status: 'error', error: 'Tool execution aborted' });
  });

  it('emits a file_write BESIDE the result of a completed write', () => {
    const out = mapAgentEventToStream(
      part({
        type: 'tool',
        tool: 'write',
        callID: 'call_1',
        state: { status: 'completed', input: { filePath: 'app/page.tsx' }, output: '' },
      }),
    );
    expect(out.map((f) => f.event)).toEqual([STREAM_TOOL_RESULT, STREAM_FILE_WRITE]);
    expect(out[1]?.data['path']).toBe('app/page.tsx');
  });

  it('does NOT emit a file_write for a write that failed', () => {
    const out = mapAgentEventToStream(
      part({
        type: 'tool',
        tool: 'write',
        callID: 'call_1',
        state: { status: 'error', input: { filePath: 'app/page.tsx' }, error: 'nope' },
      }),
    );
    expect(out.map((f) => f.event)).toEqual([STREAM_TOOL_RESULT]);
  });

  it('names every file of a patch part', () => {
    const out = mapAgentEventToStream(
      part({ type: 'patch', hash: 'abc', files: ['a.ts', 'b.ts'] }),
    );
    expect(out.map((f) => f.data['path'])).toEqual(['a.ts', 'b.ts']);
  });

  it('forwards file.edited and drops file.watcher.updated', () => {
    expect(
      mapAgentEventToStream({ type: 'file.edited', properties: { file: 'app/page.tsx' } })[0]?.data[
        'path'
      ],
    ).toBe('app/page.tsx');
    // The watcher fires for every write under the workspace, which during a
    // live dev server means `.next/` churn — tens of thousands of frames that
    // are not the agent's edits, against a durable log capped at 5,000 per run.
    expect(
      mapAgentEventToStream({ type: 'file.watcher.updated', properties: { file: '.next/x' } }),
    ).toEqual([]);
  });

  it('leaves cost_update to the driver — a step-finish is ONE step', () => {
    // The contract says the figure is cumulative, and only the driver holds the
    // running total (the watchdog's, which is what the spend cap enforces
    // against). A per-step figure under a cumulative name is the exact bug
    // run-cost.ts exists to fix.
    expect(
      mapAgentEventToStream(part({ type: 'step-finish', cost: 0.01, tokens: { input: 10 } })),
    ).toEqual([]);
  });

  it('says nothing about lifecycle the driver reports authoritatively', () => {
    for (const type of [
      'session.idle',
      'session.status',
      'session.error',
      'session.created',
      'message.updated',
      'message.part.delta',
      'server.heartbeat',
    ]) {
      expect(mapAgentEventToStream({ type, properties: {} }), type).toEqual([]);
    }
  });
});

describe('summariseToolInput', () => {
  it("truncates a write's contents instead of putting the file on the wire", () => {
    const contents = 'x'.repeat(50_000);
    const out = summariseToolInput({ filePath: 'app/page.tsx', content: contents });
    expect(out?.['filePath']).toBe('app/page.tsx');
    expect(String(out?.['content']).length).toBe(MAX_TOOL_INPUT_VALUE_CHARS + 1); // + the ellipsis
  });

  it('keeps scalars, drops nested shapes, and caps the key count', () => {
    const out = summariseToolInput({
      a: 1,
      b: true,
      c: 'x',
      d: { nested: true },
      e: [1, 2],
      f: 1,
      g: 1,
      h: 1,
      i: 1,
      j: 1,
      k: 1,
    });
    expect(out?.['d']).toBeUndefined();
    expect(out?.['e']).toBeUndefined();
    expect(Object.keys(out ?? {}).length).toBeLessThanOrEqual(8);
  });

  it('yields undefined rather than an empty object for nothing usable', () => {
    expect(summariseToolInput(undefined)).toBeUndefined();
    expect(summariseToolInput('a string')).toBeUndefined();
    expect(summariseToolInput({ only: { nested: 1 } })).toBeUndefined();
  });
});

/**
 * THE CHECKED MIRROR. `apps/api` does not depend on `@vessel/contract` — the
 * API image is built by esbuild from `apps/api` alone — so the event names are
 * spelled locally. This is what stops that copy drifting the way the hub's
 * `file:writen` did: a name that is not in the contract fails here, in the
 * package that emits it, rather than silently falling through a client's switch.
 */
describe('the local event names mirror the contract', () => {
  it('every name this module emits exists in packages/contract', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const contract = readFileSync(
      join(here, '../../../../../packages/contract/src/events/stream.ts'),
      'utf8',
    );
    const names = [
      STREAM_THINKING,
      STREAM_LOG,
      STREAM_TOOL_CALL,
      STREAM_TOOL_RESULT,
      STREAM_FILE_WRITE,
      STREAM_COST_UPDATE,
      STREAM_PLAN_READY,
      STREAM_RUN_START,
      STREAM_STATUS,
      STREAM_RUN_COMPLETE,
      STREAM_RUN_ERROR,
      STREAM_RUN_CANCELLED,
      STREAM_DONE,
    ];
    for (const name of names) {
      expect(contract, name).toContain(`= '${name}';`);
    }
  });
});
