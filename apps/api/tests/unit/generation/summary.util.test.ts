// Unit tests for summary.util — SSE buffer parsing, final-event selection, payload truncation.

import { describe, it, expect } from 'vitest';
import {
  parseSseBuffer,
  pickFinalEvent,
  truncateForSummary,
  extractCostFromFinalEvent,
} from '../../../src/services/generation/summary.util.js';

// ── parseSseBuffer ─────────────────────────────────────────────────────────────

describe('parseSseBuffer', () => {
  it('returns empty array for empty input', () => {
    expect(parseSseBuffer('')).toEqual([]);
  });

  it('parses a single event/data block', () => {
    const buf = 'event: code\ndata: {"file":"a.ts"}\n\n';
    expect(parseSseBuffer(buf)).toEqual([{ event: 'code', data: '{"file":"a.ts"}' }]);
  });

  it('parses multiple events separated by blank lines', () => {
    const buf =
      'event: progress\ndata: 50\n\n' +
      'event: code\ndata: {"file":"a.ts"}\n\n' +
      'event: complete\ndata: {"status":"ok"}\n\n';
    const events = parseSseBuffer(buf);
    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ event: 'progress', data: '50' });
    expect(events[2]).toEqual({ event: 'complete', data: '{"status":"ok"}' });
  });

  it('concatenates multi-line data fields with newlines', () => {
    const buf = 'event: code\ndata: line1\ndata: line2\ndata: line3\n\n';
    expect(parseSseBuffer(buf)).toEqual([{ event: 'code', data: 'line1\nline2\nline3' }]);
  });

  it('strips a single leading space from the data value', () => {
    const buf = 'event: code\ndata: with-space\n\n';
    expect(parseSseBuffer(buf)[0]!.data).toBe('with-space');
  });

  it('handles \\r\\n line endings', () => {
    const buf = 'event: code\r\ndata: hi\r\n\r\n';
    expect(parseSseBuffer(buf)).toEqual([{ event: 'code', data: 'hi' }]);
  });

  it('drops malformed blocks but keeps valid surrounding blocks', () => {
    const buf =
      'event: a\ndata: 1\n\n' +
      ':just-a-comment-no-fields\n\n' +
      'not-a-field-line-at-all\n\n' +
      'event: b\ndata: 2\n\n';
    const events = parseSseBuffer(buf);
    expect(events.map((e) => e.event)).toEqual(['a', 'b']);
  });

  it('treats events without data but with event field as parseable', () => {
    const buf = 'event: heartbeat\n\n';
    expect(parseSseBuffer(buf)).toEqual([{ event: 'heartbeat', data: '' }]);
  });

  it('treats events with data but no event field as parseable (event=null)', () => {
    const buf = 'data: anonymous\n\n';
    expect(parseSseBuffer(buf)).toEqual([{ event: null, data: 'anonymous' }]);
  });

  it('ignores id and retry fields', () => {
    const buf = 'id: 42\nretry: 1000\nevent: code\ndata: payload\n\n';
    expect(parseSseBuffer(buf)).toEqual([{ event: 'code', data: 'payload' }]);
  });
});

// ── pickFinalEvent ─────────────────────────────────────────────────────────────

describe('pickFinalEvent', () => {
  it('returns null for an empty list', () => {
    expect(pickFinalEvent([])).toBeNull();
  });

  it('prefers the last `complete` event over earlier ones', () => {
    const events = [
      { event: 'code', data: 'old-code' },
      { event: 'complete', data: 'first-complete' },
      { event: 'progress', data: '99' },
      { event: 'complete', data: 'last-complete' },
    ];
    expect(pickFinalEvent(events)).toEqual({ event: 'complete', data: 'last-complete' });
  });

  it('prefers any of complete/result/pipeline_complete over code', () => {
    const events = [
      { event: 'code', data: 'code-data' },
      { event: 'result', data: 'result-data' },
    ];
    expect(pickFinalEvent(events)).toEqual({ event: 'result', data: 'result-data' });
  });

  it('skips sentinel events (done, pipeline_cancelled) — their data is empty', () => {
    // Regression for Bug 2: Anton's `done` event has data `{}` and must not
    // be picked as the assistant content. Fall back to a non-sentinel.
    const events = [
      { event: 'code', data: 'code-data' },
      { event: 'done', data: '{}' },
    ];
    expect(pickFinalEvent(events)).toEqual({ event: 'code', data: 'code-data' });
  });

  it('falls back to last `code` event when no complete/done/result present', () => {
    const events = [
      { event: 'progress', data: '10' },
      { event: 'code', data: 'first-code' },
      { event: 'progress', data: '50' },
      { event: 'code', data: 'last-code' },
    ];
    expect(pickFinalEvent(events)).toEqual({ event: 'code', data: 'last-code' });
  });

  it('falls back to last-of-any when no preferred type is present', () => {
    const events = [
      { event: 'progress', data: '10' },
      { event: 'progress', data: '50' },
    ];
    expect(pickFinalEvent(events)).toEqual({ event: 'progress', data: '50' });
  });

  it('handles events with null event type', () => {
    const events = [{ event: null, data: 'orphan' }];
    expect(pickFinalEvent(events)).toEqual({ event: null, data: 'orphan' });
  });
});

// ── truncateForSummary ─────────────────────────────────────────────────────────

describe('truncateForSummary', () => {
  it('returns the input unchanged when under the cap', () => {
    expect(truncateForSummary('short', 100)).toBe('short');
  });

  it('returns the input unchanged at exactly the cap', () => {
    const s = 'a'.repeat(100);
    expect(truncateForSummary(s, 100)).toBe(s);
  });

  it('truncates from the middle when over the cap', () => {
    const s = 'a'.repeat(50) + 'b'.repeat(50);
    const result = truncateForSummary(s, 40);
    expect(result.length).toBeLessThanOrEqual(40);
    expect(result).toContain('[truncated]');
    expect(result.startsWith('a')).toBe(true);
    expect(result.endsWith('b')).toBe(true);
  });

  it('preserves head and tail content', () => {
    const head = 'HEAD-MARKER';
    const tail = 'TAIL-MARKER';
    const middle = 'x'.repeat(2000);
    const result = truncateForSummary(head + middle + tail, 200);
    expect(result.startsWith(head.slice(0, Math.min(head.length, 100)))).toBe(true);
    expect(result.endsWith(tail.slice(-Math.min(tail.length, 100)))).toBe(true);
    expect(result).toContain('[truncated]');
  });
});

// ── extractCostFromFinalEvent ──────────────────────────────────────────────────

describe('extractCostFromFinalEvent', () => {
  it('returns cost + tokens from a well-formed final event', () => {
    const event = {
      event: 'complete',
      data: JSON.stringify({
        project_id: 'p1',
        total_cost_estimate_usd: 0.0875,
        total_tokens_used: 12500,
      }),
    };
    expect(extractCostFromFinalEvent(event)).toEqual({
      costUsd: 0.0875,
      tokensUsed: 12500,
    });
  });

  it('returns nulls for missing fields, not undefined', () => {
    const event = {
      event: 'complete',
      data: JSON.stringify({ project_id: 'p1' }),
    };
    // Both fields missing → entire result is null (caller falls back).
    expect(extractCostFromFinalEvent(event)).toBeNull();
  });

  it('returns cost when only cost is present', () => {
    const event = {
      event: 'complete',
      data: JSON.stringify({ total_cost_estimate_usd: 0.05 }),
    };
    expect(extractCostFromFinalEvent(event)).toEqual({ costUsd: 0.05, tokensUsed: null });
  });

  it('returns null when data is not valid JSON', () => {
    const event = { event: 'complete', data: 'not json {{{' };
    expect(extractCostFromFinalEvent(event)).toBeNull();
  });

  it('returns null when data is empty', () => {
    const event = { event: 'complete', data: '' };
    expect(extractCostFromFinalEvent(event)).toBeNull();
  });

  it('returns null when data is JSON but not an object (e.g. "[]" or "true")', () => {
    expect(extractCostFromFinalEvent({ event: 'complete', data: '[]' })).toBeNull();
    expect(extractCostFromFinalEvent({ event: 'complete', data: 'true' })).toBeNull();
    expect(extractCostFromFinalEvent({ event: 'complete', data: 'null' })).toBeNull();
  });

  it('rejects non-numeric cost values', () => {
    const event = {
      event: 'complete',
      data: JSON.stringify({ total_cost_estimate_usd: 'free!', total_tokens_used: NaN }),
    };
    expect(extractCostFromFinalEvent(event)).toBeNull();
  });

  it('rejects Infinity / -Infinity from a buggy provider', () => {
    const event = {
      event: 'complete',
      data: '{"total_cost_estimate_usd": 1e9999}',
    };
    // 1e9999 parses to Infinity, which Number.isFinite rejects → null.
    expect(extractCostFromFinalEvent(event)).toBeNull();
  });
});
