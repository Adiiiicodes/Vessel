// Unit tests for buildProxyHeaders — the allowlist filter applied to every
// request proxied to a user container. Tests verify:
//   - blocked headers (auth-bearing) are stripped
//   - allowlisted headers pass through
//   - host is always overridden with the target
//   - case-insensitive matching (HTTP headers are case-insensitive)
//   - unknown / custom headers are silently dropped

import { describe, it, expect } from 'vitest';
import { buildProxyHeaders } from '../../../src/services/sandbox/utils/proxy-headers.util.js';

describe('buildProxyHeaders()', () => {
  // ── Blocked headers ─────────────────────────────────────────────────────────

  it('strips authorization', () => {
    const out = buildProxyHeaders({ authorization: 'Bearer secret-jwt' }, 'localhost:3000');
    expect(out['authorization']).toBeUndefined();
  });

  it('strips cookie', () => {
    const out = buildProxyHeaders({ cookie: 'session=abc; auth=xyz' }, 'localhost:3000');
    expect(out['cookie']).toBeUndefined();
  });

  it('strips x-internal-secret', () => {
    const out = buildProxyHeaders({ 'x-internal-secret': 'top-secret' }, 'localhost:3000');
    expect(out['x-internal-secret']).toBeUndefined();
  });

  it('strips x-forwarded-for', () => {
    const out = buildProxyHeaders({ 'x-forwarded-for': '1.2.3.4' }, 'localhost:3000');
    expect(out['x-forwarded-for']).toBeUndefined();
  });

  it('strips arbitrary unknown custom headers', () => {
    const out = buildProxyHeaders({ 'x-my-app-secret': 'value' }, 'localhost:3000');
    expect(out['x-my-app-secret']).toBeUndefined();
  });

  // ── Allowlisted headers ─────────────────────────────────────────────────────

  it('forwards content-type', () => {
    const out = buildProxyHeaders({ 'content-type': 'application/json' }, 'localhost:3000');
    expect(out['content-type']).toBe('application/json');
  });

  it('forwards content-length', () => {
    const out = buildProxyHeaders({ 'content-length': '42' }, 'localhost:3000');
    expect(out['content-length']).toBe('42');
  });

  it('forwards accept', () => {
    const out = buildProxyHeaders({ accept: 'text/html,application/json' }, 'localhost:3000');
    expect(out['accept']).toBe('text/html,application/json');
  });

  it('forwards accept-encoding', () => {
    const out = buildProxyHeaders({ 'accept-encoding': 'gzip, deflate' }, 'localhost:3000');
    expect(out['accept-encoding']).toBe('gzip, deflate');
  });

  it('forwards accept-language', () => {
    const out = buildProxyHeaders({ 'accept-language': 'en-US,en;q=0.9' }, 'localhost:3000');
    expect(out['accept-language']).toBe('en-US,en;q=0.9');
  });

  it('forwards cache-control', () => {
    const out = buildProxyHeaders({ 'cache-control': 'no-cache' }, 'localhost:3000');
    expect(out['cache-control']).toBe('no-cache');
  });

  it('forwards range', () => {
    const out = buildProxyHeaders({ range: 'bytes=0-1023' }, 'localhost:3000');
    expect(out['range']).toBe('bytes=0-1023');
  });

  it('forwards if-none-match', () => {
    const out = buildProxyHeaders({ 'if-none-match': '"etag123"' }, 'localhost:3000');
    expect(out['if-none-match']).toBe('"etag123"');
  });

  it('forwards if-modified-since', () => {
    const out = buildProxyHeaders({ 'if-modified-since': 'Mon, 01 Jan 2024 00:00:00 GMT' }, 'localhost:3000');
    expect(out['if-modified-since']).toBe('Mon, 01 Jan 2024 00:00:00 GMT');
  });

  it('forwards user-agent', () => {
    const out = buildProxyHeaders({ 'user-agent': 'Mozilla/5.0' }, 'localhost:3000');
    expect(out['user-agent']).toBe('Mozilla/5.0');
  });

  // ── host override ───────────────────────────────────────────────────────────

  it('always sets host to the target, regardless of incoming host', () => {
    const out = buildProxyHeaders({ host: 'app.microdolphin.com' }, 'localhost:8100');
    expect(out['host']).toBe('localhost:8100');
  });

  it('sets host even when incoming headers are empty', () => {
    const out = buildProxyHeaders({}, 'localhost:9000');
    expect(out['host']).toBe('localhost:9000');
  });

  // ── Case insensitivity ──────────────────────────────────────────────────────

  it('normalises header names to lowercase', () => {
    const out = buildProxyHeaders({ 'Content-Type': 'text/plain' }, 'localhost:3000');
    // Should appear under the lowercase key
    expect(out['content-type']).toBe('text/plain');
    // Should NOT appear under the mixed-case key
    expect(out['Content-Type']).toBeUndefined();
  });

  it('strips mixed-case blocked headers', () => {
    const out = buildProxyHeaders({ Authorization: 'Bearer tok' }, 'localhost:3000');
    expect(out['authorization']).toBeUndefined();
    expect(out['Authorization']).toBeUndefined();
  });

  // ── Edge cases ──────────────────────────────────────────────────────────────

  it('skips headers with undefined values', () => {
    const out = buildProxyHeaders({ 'content-type': undefined }, 'localhost:3000');
    expect(out['content-type']).toBeUndefined();
  });

  it('passes through array values for allowlisted headers', () => {
    const out = buildProxyHeaders({ accept: ['text/html', 'application/json'] }, 'localhost:3000');
    expect(out['accept']).toEqual(['text/html', 'application/json']);
  });

  it('returns only host when all incoming headers are blocked', () => {
    const out = buildProxyHeaders({
      authorization: 'Bearer tok',
      cookie: 'session=x',
      'x-internal-secret': 'sec',
    }, 'localhost:3000');
    expect(Object.keys(out)).toEqual(['host']);
  });
});
