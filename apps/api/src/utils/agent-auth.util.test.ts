import { describe, it, expect } from 'vitest';
import { agentPassword, agentAuthHeaders, agentAnswered } from './agent-auth.util.js';

describe('agent auth', () => {
  it('derives a stable, per-workspace password', () => {
    const a = agentPassword('ws-a', 's3cret');
    expect(a).toBe(agentPassword('ws-a', 's3cret'));
    expect(a).not.toBe(agentPassword('ws-b', 's3cret'));
    expect(a).not.toBe(agentPassword('ws-a', 'other'));
  });

  // The Go hub computes the same value (apps/hub/internal/agentauth). If this
  // vector changes, change it there too, or the hub's agent calls all 401.
  it('matches the vector the hub is tested against', () => {
    expect(agentPassword('11111111-1111-4111-8111-111111111111', 'test-secret')).toBe(
      'b6cb1d49cf1123f36515536eaa474ddf761719dc869bc7d48539ed3ac3193950',
    );
  });

  it('is off without a secret', () => {
    expect(agentPassword('ws-a', '')).toBeNull();
    expect(agentAuthHeaders('ws-a', '')).toEqual({});
    expect(agentAuthHeaders(undefined, 's3cret')).toEqual({});
  });

  it('sends Basic opencode:<password>', () => {
    const { authorization } = agentAuthHeaders('ws-a', 's3cret');
    expect(Buffer.from(authorization!.slice(6), 'base64').toString()).toBe(
      `opencode:${agentPassword('ws-a', 's3cret')}`,
    );
  });

  it('counts a 401 as the agent answering', () => {
    expect(agentAnswered({ ok: false, status: 401 })).toBe(true);
    expect(agentAnswered({ ok: false, status: 503 })).toBe(false);
  });
});
