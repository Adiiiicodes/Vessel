import { describe, it, expect } from 'vitest';
import { resolveUpstreamPort } from '../../../src/services/sandbox/routes/sandbox.routes.js';
import type { ContainerState } from '../../../src/services/sandbox/sandbox.types.js';

function state(overrides: Partial<ContainerState> = {}): ContainerState {
  return {
    projectId: 'p1',
    generationId: 'g1',
    userId: 'u1',
    status: 'running',
    port: 12001,
    ...overrides,
  } as ContainerState;
}

describe('resolveUpstreamPort', () => {
  it('routes /api/* to the backend port when backendPort is bound', () => {
    expect(resolveUpstreamPort(state({ backendPort: 12002 }), 'api/users')).toBe(12002);
    expect(resolveUpstreamPort(state({ backendPort: 12002 }), 'api/')).toBe(12002);
    expect(resolveUpstreamPort(state({ backendPort: 12002 }), 'api/v1/items/42')).toBe(12002);
  });

  it('routes non-api paths to the frontend port', () => {
    expect(resolveUpstreamPort(state({ backendPort: 12002 }), '')).toBe(12001);
    expect(resolveUpstreamPort(state({ backendPort: 12002 }), 'index.html')).toBe(12001);
    expect(resolveUpstreamPort(state({ backendPort: 12002 }), 'static/style.css')).toBe(12001);
    expect(resolveUpstreamPort(state({ backendPort: 12002 }), '_next/static/chunk.js')).toBe(12001);
  });

  it('falls back to frontend port when /api but no backend port bound', () => {
    // Next.js fullstack: /api/* must route to the frontend's own Next.js
    // dev server which serves API route handlers in-process.
    expect(resolveUpstreamPort(state({}), 'api/users')).toBe(12001);
    // Same for pre-Phase-2 warm containers that lack a backend port.
    expect(resolveUpstreamPort(state({ backendPort: undefined }), 'api/users')).toBe(12001);
  });

  it('does not match path segments that merely start with the letters "api"', () => {
    // Important: only `api/` (with trailing slash) is the API namespace.
    // A frontend route called /apis or /apidocs must NOT be redirected.
    expect(resolveUpstreamPort(state({ backendPort: 12002 }), 'apis')).toBe(12001);
    expect(resolveUpstreamPort(state({ backendPort: 12002 }), 'apidocs/index.html')).toBe(12001);
  });
});
