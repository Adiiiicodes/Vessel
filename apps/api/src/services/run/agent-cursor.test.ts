import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  AGENT_CURSOR_ORIGIN,
  CONTRACT_VERSION,
  SERVER_AGENT_CURSOR,
  cursorFrom,
  withAgentCursor,
} from './agent-cursor.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOCKET = readFileSync(
  resolve(HERE, '../../../../../packages/contract/src/events/socket.ts'),
  'utf8',
);

function harness(publishImpl?: () => Promise<unknown>) {
  const frames: [string, unknown][] = [];
  const published: { channel: string; message: Record<string, any> }[] = [];
  const warn = vi.fn();
  const writer = withAgentCursor(
    { write: (e, d) => frames.push([e, d]) },
    {
      redis: {
        publish: (channel, message) => {
          published.push({ channel, message: JSON.parse(message) });
          return publishImpl ? publishImpl() : Promise.resolve(1);
        },
      },
      workspaceId: 'ws-1',
      runId: 'run-9',
      userId: 'u-1',
      log: { warn },
    },
  );
  const payloads = () => published.map((p) => p.message.frame.payload);
  return { writer, frames, published, payloads, warn };
}

describe('the contract mirror', () => {
  it('matches packages/contract', () => {
    expect(SOCKET).toContain(`AgentCursor: '${SERVER_AGENT_CURSOR}'`);
    expect(SOCKET).toContain(`export const CONTRACT_VERSION = ${CONTRACT_VERSION};`);
    const body = /export interface AgentCursorPayload \{([^}]*)\}/.exec(SOCKET)?.[1] ?? '';
    const fields = [...body.matchAll(/^\s*(\w+\??):/gm)].map((m) => m[1]).sort();
    expect(fields).toEqual(['active', 'activity?', 'find?', 'line?', 'path?', 'runId', 'startedBy']);
  });
});

describe('cursorFrom', () => {
  it('puts a read at its offset, workspace-relative', () => {
    expect(cursorFrom('tool_call', { name: 'read', input: { filePath: '/app/app/page.tsx', offset: 40 } }))
      .toEqual({ path: 'app/page.tsx', activity: 'read', line: 40 });
    expect(cursorFrom('tool_call', { name: 'read', input: { filePath: 'a.ts' } }))
      .toEqual({ path: 'a.ts', activity: 'read', line: 1 });
  });

  it('gives an edit up to three lines of the text it replaces, from the first non-blank one', () => {
    expect(cursorFrom('tool_call', {
      name: 'edit',
      input: { filePath: '/app/a.ts', oldString: '\n  \n  }\n  return x;\n}\nmore' },
    })).toEqual({ path: 'a.ts', activity: 'edit', find: '  }\n  return x;\n}' });
  });

  it('says nothing for a pending call with no input yet, or a tool with no file', () => {
    expect(cursorFrom('tool_call', { name: 'read', status: 'pending' })).toBeNull();
    expect(cursorFrom('tool_call', { name: 'bash', input: { command: 'ls' } })).toBeNull();
    expect(cursorFrom('tool_call', { name: 'grep', input: { pattern: 'x', path: '/app' } })).toBeNull();
    expect(cursorFrom('thinking', { text: 'hm' })).toBeNull();
  });

  it('takes a file_write path as it is (already workspace-relative)', () => {
    expect(cursorFrom('file_write', { engine: 'astra', path: 'app/x.tsx' }))
      .toEqual({ path: 'app/x.tsx', activity: 'write' });
  });
});

describe('withAgentCursor', () => {
  it('forwards every frame untouched and publishes to the room bus in the hub envelope', () => {
    const h = harness();
    const data = { name: 'read', callId: 'c1', status: 'running', input: { filePath: '/app/a.ts' } };
    h.writer.write('tool_call', data);

    expect(h.frames).toEqual([['tool_call', data]]);
    expect(h.published).toHaveLength(1);
    const { channel, message } = h.published[0]!;
    expect(channel).toBe('hub:room:ws-1');
    expect(message.origin).toBe(AGENT_CURSOR_ORIGIN);
    expect(message.frame).toMatchObject({ v: 1, event: 'agent:cursor' });
    expect(message.frame.payload).toEqual({
      runId: 'run-9', startedBy: 'u-1', active: true, path: 'a.ts', activity: 'read', line: 1,
    });
  });

  it('publishes one move for pending+running and for the file_write that follows an edit', () => {
    const h = harness();
    const edit = { filePath: '/app/a.ts', oldString: 'old', newString: 'new' };
    h.writer.write('tool_call', { name: 'edit', callId: 'c1', status: 'pending', input: edit });
    h.writer.write('tool_call', { name: 'edit', callId: 'c1', status: 'running', input: edit });
    h.writer.write('tool_result', { name: 'edit', callId: 'c1', status: 'completed' });
    h.writer.write('file_write', { engine: 'astra', path: 'a.ts' });
    h.writer.write('file_write', { engine: 'astra', path: 'b.ts' });

    expect(h.payloads().map((p) => [p.path, p.activity])).toEqual([
      ['a.ts', 'edit'],
      ['b.ts', 'write'],
    ]);
  });

  it('ends the caret once when the run ends, and stays quiet after', () => {
    const h = harness();
    h.writer.write('tool_call', { name: 'read', input: { filePath: 'a.ts' } });
    h.writer.write('run_complete', {});
    h.writer.write('done', {});
    h.writer.write('tool_call', { name: 'read', input: { filePath: 'b.ts' } });

    expect(h.payloads()).toEqual([
      expect.objectContaining({ active: true, path: 'a.ts' }),
      { runId: 'run-9', startedBy: 'u-1', active: false },
    ]);
    expect(h.frames.map(([e]) => e)).toEqual(['tool_call', 'run_complete', 'done', 'tool_call']);
  });

  it('publishes nothing for a run that never touched a file', () => {
    const h = harness();
    h.writer.write('thinking', { text: 'hm' });
    h.writer.write('run_error', {});
    expect(h.published).toHaveLength(0);
  });

  it('logs a failed publish and never throws into the turn', async () => {
    const h = harness(() => Promise.reject(new Error('redis down')));
    expect(() => h.writer.write('tool_call', { name: 'read', input: { filePath: 'a.ts' } })).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-9' }),
      'agent_cursor_publish_failed',
    );
    expect(h.frames).toHaveLength(1);
  });
});
