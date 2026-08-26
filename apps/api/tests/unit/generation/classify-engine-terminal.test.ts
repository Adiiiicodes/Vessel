// Unit tests for classifyEngineTerminal (STREAM-1) — the legacy Anton proxy's
// terminal-event classifier. Confirmed against Anton-v2/server/routes/stream.py:
// a healthy run emits exactly one of pipeline_complete / pipeline_error /
// pipeline_timeout / pipeline_cancelled as its terminator.

import { describe, it, expect } from 'vitest';
import { classifyEngineTerminal } from '../../../src/services/generation/routes/generation.routes.js';
import type { SseEvent } from '../../../src/services/generation/summary.util.js';

function ev(event: string | null, data: string): SseEvent {
  return { event, data };
}

describe('classifyEngineTerminal', () => {
  it('returns "completed" for a pipeline_complete event with status success', () => {
    const events = [ev('pipeline_complete', JSON.stringify({ status: 'success' }))];
    expect(classifyEngineTerminal(events)).toBe('completed');
  });

  it('returns "completed" when status is nested under data (StreamEvent envelope)', () => {
    const events = [
      ev('pipeline_complete', JSON.stringify({ data: { status: 'success' } })),
    ];
    expect(classifyEngineTerminal(events)).toBe('completed');
  });

  it('returns "failed_anton" for pipeline_complete with status failure', () => {
    const events = [ev('pipeline_complete', JSON.stringify({ status: 'failure' }))];
    expect(classifyEngineTerminal(events)).toBe('failed_anton');
  });

  it('returns "completed" for pipeline_complete with status partial_failure', () => {
    // partial_failure = usable published artifact with non-fatal issues —
    // must match the warm-path classifier (terminalOutcomeForEvent).
    const events = [
      ev('pipeline_complete', JSON.stringify({ data: { status: 'partial_failure' } })),
    ];
    expect(classifyEngineTerminal(events)).toBe('completed');
  });

  it('treats a malformed pipeline_complete payload as success (existing behavior)', () => {
    const events = [ev('pipeline_complete', 'not json {{{')];
    expect(classifyEngineTerminal(events)).toBe('completed');
  });

  it('returns "failed_anton" for a pipeline_error event', () => {
    const events = [
      ev('agent_start', '{}'),
      ev('pipeline_error', JSON.stringify({ data: { error: 'boom' } })),
    ];
    expect(classifyEngineTerminal(events)).toBe('failed_anton');
  });

  it('returns "timed_out" for a pipeline_timeout event', () => {
    const events = [
      ev('agent_start', '{}'),
      ev('pipeline_timeout', JSON.stringify({ data: { limit_seconds: 1800 } })),
    ];
    expect(classifyEngineTerminal(events)).toBe('timed_out');
  });

  it('returns "aborted_by_user" for a pipeline_cancelled event', () => {
    const events = [
      ev('agent_start', '{}'),
      ev('pipeline_cancelled', JSON.stringify({ data: { reason: 'user_cancelled' } })),
    ];
    expect(classifyEngineTerminal(events)).toBe('aborted_by_user');
  });

  it('returns null when no terminal event is present at all', () => {
    const events = [ev('agent_start', '{}'), ev('tool_call', '{}'), ev('agent_complete', '{}')];
    expect(classifyEngineTerminal(events)).toBeNull();
  });

  it('returns null for an empty event list', () => {
    expect(classifyEngineTerminal([])).toBeNull();
  });

  it('scans backwards — the LAST terminal event wins over an earlier one', () => {
    const events = [
      ev('pipeline_error', JSON.stringify({ data: { error: 'first attempt' } })),
      ev('agent_start', '{}'),
      ev('pipeline_complete', JSON.stringify({ status: 'success' })),
    ];
    expect(classifyEngineTerminal(events)).toBe('completed');
  });
});
