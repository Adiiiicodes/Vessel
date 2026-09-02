// What the per-IP rate limiter is NOT allowed to count.
//
// Found by loading the socket (T116): the hub sends
// `POST /internal/workspaces/:id/heartbeat` once per join and then on a timer,
// over the compose network, from ONE container — so every one of those calls
// lands on the same `rl:<ip>` key. At 150 concurrent sockets the API answered
// 54 of its own hub's heartbeats with 429, and at 200 sockets 104.
//
// The predicate is tested rather than the hook, deliberately: standing up
// Fastify and Redis to assert a string prefix would be a test of ioredis.

import { describe, it, expect } from 'vitest';
import { isRateLimitBypassed } from './rate-limit-bypass.js';

describe('isRateLimitBypassed', () => {
  it('bypasses the authenticated internal service surface', () => {
    expect(isRateLimitBypassed('/internal/workspaces/abc/heartbeat')).toBe(true);
    expect(isRateLimitBypassed('/internal/workspaces/abc/scm/push')).toBe(true);
  });

  it('bypasses health probes', () => {
    expect(isRateLimitBypassed('/health/live')).toBe(true);
    expect(isRateLimitBypassed('/health/ready')).toBe(true);
  });

  it('still counts every public route', () => {
    expect(isRateLimitBypassed('/workspaces')).toBe(false);
    expect(isRateLimitBypassed('/auth/login')).toBe(false);
    expect(isRateLimitBypassed('/projects/abc')).toBe(false);
  });

  // Without the trailing slash, a public route that merely starts with the word
  // would become an unmetered endpoint for anybody who found it.
  it('does not bypass a public route that merely starts with the word', () => {
    expect(isRateLimitBypassed('/internal-docs')).toBe(false);
    expect(isRateLimitBypassed('/internals')).toBe(false);
  });
});
