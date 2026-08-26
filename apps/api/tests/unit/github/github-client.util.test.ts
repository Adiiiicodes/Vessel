// Unit tests for GitHub client utility functions
// These build URLs that are sent to GitHub — wrong URLs = broken OAuth flow.

import { describe, it, expect } from 'vitest';
import {
  buildOAuthUrl,
  getTokenExchangeUrl,
} from '../../../src/services/github/utils/github-client.util.js';

// ── buildOAuthUrl ──────────────────────────────────────────────────────────────

describe('buildOAuthUrl', () => {
  const CLIENT_ID = 'Iv1.abc123';
  const STATE = 'random-csrf-state-token';
  const CALLBACK = 'https://api.microdolphin.com/github/callback';

  it('returns a URL pointing to GitHub OAuth authorize endpoint', () => {
    const url = buildOAuthUrl(CLIENT_ID, STATE, CALLBACK);
    expect(url).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize/);
  });

  it('includes client_id in the query string', () => {
    const url = buildOAuthUrl(CLIENT_ID, STATE, CALLBACK);
    expect(url).toContain(`client_id=${CLIENT_ID}`);
  });

  it('includes state in the query string (CSRF protection)', () => {
    const url = buildOAuthUrl(CLIENT_ID, STATE, CALLBACK);
    expect(url).toContain(`state=${STATE}`);
  });

  it('includes redirect_uri (URL-encoded callback URL)', () => {
    const url = buildOAuthUrl(CLIENT_ID, STATE, CALLBACK);
    expect(url).toContain('redirect_uri=');
    expect(decodeURIComponent(url)).toContain(CALLBACK);
  });

  it('sets allow_signup=false to prevent new account creation', () => {
    const url = buildOAuthUrl(CLIENT_ID, STATE, CALLBACK);
    expect(url).toContain('allow_signup=false');
  });

  it('produces a parseable URL', () => {
    const url = buildOAuthUrl(CLIENT_ID, STATE, CALLBACK);
    expect(() => new URL(url)).not.toThrow();
  });

  it('encodes special characters in the state token', () => {
    const specialState = 'state with spaces & symbols=!';
    const url = buildOAuthUrl(CLIENT_ID, specialState, CALLBACK);
    const parsed = new URL(url);
    expect(parsed.searchParams.get('state')).toBe(specialState);
  });

  it('different states produce different URLs (no caching)', () => {
    const url1 = buildOAuthUrl(CLIENT_ID, 'state-one', CALLBACK);
    const url2 = buildOAuthUrl(CLIENT_ID, 'state-two', CALLBACK);
    expect(url1).not.toBe(url2);
  });
});

// ── getTokenExchangeUrl ────────────────────────────────────────────────────────

describe('getTokenExchangeUrl', () => {
  it('returns the GitHub OAuth access_token endpoint', () => {
    expect(getTokenExchangeUrl()).toBe('https://github.com/login/oauth/access_token');
  });

  it('returns the same URL on every call (deterministic)', () => {
    expect(getTokenExchangeUrl()).toBe(getTokenExchangeUrl());
  });
});
