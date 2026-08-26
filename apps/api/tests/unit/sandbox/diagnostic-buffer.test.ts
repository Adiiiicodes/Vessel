import { describe, it, expect } from 'vitest';
import { DiagnosticBuffer } from '../../../src/services/sandbox/diagnostic-buffer.js';

describe('DiagnosticBuffer', () => {
  it('appends single chunks and tails them in order', () => {
    const buf = new DiagnosticBuffer();
    buf.append('c1', 'line one\nline two\nline three');
    expect(buf.tail('c1')).toEqual(['line one', 'line two', 'line three']);
  });

  it('ignores empty lines', () => {
    const buf = new DiagnosticBuffer();
    buf.append('c1', '\n\nfoo\n\nbar\n');
    expect(buf.tail('c1')).toEqual(['foo', 'bar']);
  });

  it('wraps around after 500 lines (FIFO eviction)', () => {
    const buf = new DiagnosticBuffer();
    for (let i = 0; i < 600; i++) buf.append('c1', `line-${i}`);
    const lines = buf.tail('c1');
    expect(lines.length).toBe(500);
    expect(lines[0]).toBe('line-100');
    expect(lines[499]).toBe('line-599');
  });

  it('tail(n) returns the last n entries', () => {
    const buf = new DiagnosticBuffer();
    for (let i = 0; i < 50; i++) buf.append('c1', `line-${i}`);
    const last10 = buf.tail('c1', 10);
    expect(last10.length).toBe(10);
    expect(last10[0]).toBe('line-40');
    expect(last10[9]).toBe('line-49');
  });

  it('isolates buffers per containerId', () => {
    const buf = new DiagnosticBuffer();
    buf.append('a', 'a-line');
    buf.append('b', 'b-line');
    expect(buf.tail('a')).toEqual(['a-line']);
    expect(buf.tail('b')).toEqual(['b-line']);
  });

  it('returns empty for an unknown container', () => {
    const buf = new DiagnosticBuffer();
    expect(buf.tail('nope')).toEqual([]);
  });

  it('clear() drops a container buffer', () => {
    const buf = new DiagnosticBuffer();
    buf.append('c1', 'x');
    expect(buf.size()).toBe(1);
    buf.clear('c1');
    expect(buf.size()).toBe(0);
    expect(buf.tail('c1')).toEqual([]);
  });
});
