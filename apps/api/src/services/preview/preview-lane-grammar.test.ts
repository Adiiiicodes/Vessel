// The preview lane grammar: `<lane>-<projectId>` in ONE DNS label.
//
// WHY ONE LABEL. `api-<uuid>` contains no dot, so a single
// `*.live.<domain>` wildcard certificate covers every lane of every workspace.
// Nesting it as `api.<uuid>.live.<domain>` would need a second-level wildcard,
// which public CAs do not issue.
//
// WHY THE TAIL DISAMBIGUATES, NOT THE PREFIX. A project id is a UUID and UUIDs
// contain hyphens, so splitting on the first hyphen tears a bare id in half:
// `2f1a3b4c-...` would parse as lane `2f1a3b4c`. The tail is therefore required
// to BE a UUID before the head counts as a lane.

import { describe, it, expect } from 'vitest';

import { parsePreviewLabel, resolveLanePort } from './preview-proxy.util.js';
import type { PreviewTarget } from './preview.types.js';

const ID = '550e8400-e29b-41d4-a716-446655440000';

function target(ports: PreviewTarget['ports'], strategy = 'web'): PreviewTarget {
  return { projectId: ID, containerIp: '172.31.0.7', ports, strategy, status: 'ready', updatedAt: 1 };
}

describe('parsePreviewLabel', () => {
  it('reads a bare project id as "the default lane"', () => {
    expect(parsePreviewLabel(ID)).toEqual({ projectId: ID, lane: null });
  });

  // The regression this whole design exists to avoid.
  it('does NOT tear a bare UUID at its first hyphen', () => {
    const parsed = parsePreviewLabel(ID);
    expect(parsed?.projectId).toBe(ID);
    expect(parsed?.lane).toBeNull();
  });

  it('splits a named lane', () => {
    expect(parsePreviewLabel(`api-${ID}`)).toEqual({ projectId: ID, lane: 'api' });
    expect(parsePreviewLabel(`mobile-${ID}`)).toEqual({ projectId: ID, lane: 'mobile' });
  });

  it('splits a numeric lane', () => {
    expect(parsePreviewLabel(`3001-${ID}`)).toEqual({ projectId: ID, lane: '3001' });
  });

  it('lowercases the lane so DNS case-insensitivity does not create two lanes', () => {
    expect(parsePreviewLabel(`API-${ID}`)?.lane).toBe('api');
  });

  it('treats a lane with a non-UUID tail as one opaque id, not a lane', () => {
    // `not-a-uuid` must not resolve as lane `not` — the caller will fail to find
    // the project and answer 503, which is the honest outcome.
    expect(parsePreviewLabel('not-a-uuid')).toEqual({ projectId: 'not-a-uuid', lane: null });
  });

  it('rejects an empty label', () => {
    expect(parsePreviewLabel('')).toBeNull();
  });
});

describe('resolveLanePort', () => {
  const t = target([
    { name: 'web', port: 3000, visibility: 'private' },
    { name: 'api', port: 5000, visibility: 'public' },
  ]);

  it('resolves a declared name', () => {
    expect(resolveLanePort(t, 'api')?.port).toBe(5000);
    expect(resolveLanePort(t, 'web')?.port).toBe(3000);
  });

  it('resolves a numeric label against a DECLARED port', () => {
    expect(resolveLanePort(t, '5000')?.port).toBe(5000);
  });

  // THE SECURITY PROPERTY. Without it, `8000-<id>.live.<domain>` would proxy to
  // the agent's own control port, and any port number would be reachable — a
  // port scanner inside the container, handed to whoever can reach the preview
  // domain.
  it('refuses a numeric label the workspace never declared', () => {
    expect(resolveLanePort(t, '8000')).toBeUndefined();
    expect(resolveLanePort(t, '22')).toBeUndefined();
  });

  it('refuses an unknown name', () => {
    expect(resolveLanePort(t, 'admin')).toBeUndefined();
  });

  it('falls back to the web lane for a bare host with no request signals', () => {
    expect(resolveLanePort(t, null)?.name).toBe('web');
  });

  it('falls back to the first port when nothing is named web', () => {
    const odd = target([{ name: 'docs', port: 4321, visibility: 'private' }]);
    expect(resolveLanePort(odd, null)?.port).toBe(4321);
  });
});
