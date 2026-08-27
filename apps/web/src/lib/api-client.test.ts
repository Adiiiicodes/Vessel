/**
 * The 401 path — T079 defect 4, the redirect loop.
 *
 * The module keeps two pieces of state that outlive a single call: the
 * `sessionEnding` re-entrancy flag and the in-flight refresh promise. Both are
 * the point of the fix, so every test imports a FRESH copy of the module
 * (`vi.resetModules()` + dynamic import) rather than reaching for a reset hook
 * that production code would have no other reason to export.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const API = 'https://api.vessel.localhost';

type ApiClient = typeof import('./api-client');

/** A fetch Response stand-in — only what `request()` actually reads. */
function json(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

async function freshClient(): Promise<ApiClient> {
  vi.resetModules();
  return import('./api-client');
}

beforeEach(() => {
  localStorage.clear();
  document.cookie = 'vessel-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('request() on 401', () => {
  it('refreshes once and retries the original request with the new token', async () => {
    const client = await freshClient();
    client.setToken('stale-token');

    const seen: Array<{ url: string; auth?: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.[
        'Authorization'
      ];
      seen.push({ url, auth });
      if (url === `${API}/auth/refresh`) {
        return json(200, { tokens: { accessToken: 'fresh-token' } });
      }
      return auth === 'Bearer fresh-token'
        ? json(200, { projects: ['p1'] })
        : json(401, { error: 'token expired' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const toLogin = vi
      .spyOn(client.sessionNavigation, 'toLogin')
      // Stubbed out: jsdom cannot navigate, and the real setter logs a
      // "Not implemented" stack for every assertion below.
      .mockImplementation(() => {});

    await expect(client.api.get<{ projects: string[] }>('/projects')).resolves.toEqual({
      projects: ['p1'],
    });

    expect(seen.map((c) => c.url)).toEqual([
      `${API}/projects`,
      `${API}/auth/refresh`,
      `${API}/projects`,
    ]);
    expect(seen[2].auth).toBe('Bearer fresh-token');
    expect(localStorage.getItem('vessel-token')).toBe('fresh-token');
    // A refresh that worked is not a logout. Nothing navigates.
    expect(toLogin).not.toHaveBeenCalled();
  });

  it('retries at most once — a second 401 ends the session instead of looping', async () => {
    const client = await freshClient();
    client.setToken('stale-token');

    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url);
      if (url === `${API}/auth/refresh`) {
        return json(200, { accessToken: 'fresh-token' });
      }
      if (url === `${API}/auth/logout`) return json(200, {});
      return json(401, { error: 'revoked' }); // the retry 401s too
    });
    vi.stubGlobal('fetch', fetchMock);
    const toLogin = vi
      .spyOn(client.sessionNavigation, 'toLogin')
      // Stubbed out: jsdom cannot navigate, and the real setter logs a
      // "Not implemented" stack for every assertion below.
      .mockImplementation(() => {});

    await expect(client.api.get('/projects')).rejects.toMatchObject({
      status: 401,
      error: 'Session expired',
    });

    expect(urls.filter((u) => u === `${API}/auth/refresh`)).toHaveLength(1);
    expect(urls.filter((u) => u === `${API}/projects`)).toHaveLength(2);
    expect(toLogin).toHaveBeenCalledTimes(1);
  });

  it('clears storage AND the cookie, calls logout, and redirects exactly once', async () => {
    const client = await freshClient();
    client.setToken('dead-token');
    client.setStoredUser({ id: 'u1', username: 'ada', email: 'a@b.c' });
    expect(document.cookie).toContain('vessel-token=dead-token');

    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === `${API}/auth/refresh`) return json(401, { error: 'no session' });
      if (url === `${API}/auth/logout`) return json(200, {});
      return json(401, { error: 'unauthorized' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const toLogin = vi
      .spyOn(client.sessionNavigation, 'toLogin')
      // Stubbed out: jsdom cannot navigate, and the real setter logs a
      // "Not implemented" stack for every assertion below.
      .mockImplementation(() => {});

    await expect(client.api.get('/projects')).rejects.toMatchObject({ status: 401 });

    expect(calls).toContain(`POST ${API}/auth/logout`);
    expect(calls.filter((c) => c.endsWith('/auth/logout'))).toHaveLength(1);
    expect(toLogin).toHaveBeenCalledTimes(1);

    // Both halves of the session are gone. Leaving the cookie was the loop:
    // middleware.ts only checks that it exists, so /login bounced straight
    // back to /dashboard.
    expect(localStorage.getItem('vessel-token')).toBeNull();
    expect(localStorage.getItem('vessel-user')).toBeNull();
    expect(document.cookie).not.toContain('vessel-token=dead-token');
  });

  it('shares one refresh and one redirect between concurrent 401s', async () => {
    const client = await freshClient();
    client.setToken('dead-token');

    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      // A tick of latency, so the second request's 401 lands while the first
      // one's refresh is still in flight — the concurrent case.
      await new Promise((r) => setTimeout(r, 0));
      if (url === `${API}/auth/refresh`) return json(401, { error: 'no session' });
      if (url === `${API}/auth/logout`) return json(200, {});
      return json(401, { error: 'unauthorized' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const toLogin = vi
      .spyOn(client.sessionNavigation, 'toLogin')
      // Stubbed out: jsdom cannot navigate, and the real setter logs a
      // "Not implemented" stack for every assertion below.
      .mockImplementation(() => {});

    const results = await Promise.allSettled([
      client.api.get('/projects'),
      client.api.get('/teams/t1'),
    ]);

    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(calls.filter((c) => c.endsWith('/auth/refresh'))).toHaveLength(1);
    expect(calls.filter((c) => c.endsWith('/auth/logout'))).toHaveLength(1);
    expect(toLogin).toHaveBeenCalledTimes(1);
  });

  it('leaves a 401 from /auth/login alone — a wrong password is not an expired session', async () => {
    const client = await freshClient();

    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      calls.push(url);
      return json(401, { error: 'Invalid email or password' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const toLogin = vi
      .spyOn(client.sessionNavigation, 'toLogin')
      // Stubbed out: jsdom cannot navigate, and the real setter logs a
      // "Not implemented" stack for every assertion below.
      .mockImplementation(() => {});

    await expect(
      client.api.post('/auth/login', { email: 'a@b.c', password: 'nope' }),
    ).rejects.toMatchObject({ status: 401, error: 'Invalid email or password' });

    expect(calls).toEqual([`${API}/auth/login`]);
    expect(toLogin).not.toHaveBeenCalled();
  });
});

describe('refreshSession()', () => {
  it('sends no body and includes credentials, because the cookie is HttpOnly', async () => {
    const client = await freshClient();
    let init: RequestInit | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options?: RequestInit) => {
        init = options;
        return json(200, { tokens: { accessToken: 'fresh' } });
      }),
    );

    await expect(client.refreshSession()).resolves.toBe('fresh');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('include');
    expect(init?.body).toBeUndefined();
    // The new token reaches BOTH stores, or the middleware gates on a stale one.
    expect(localStorage.getItem('vessel-token')).toBe('fresh');
    expect(document.cookie).toContain('vessel-token=fresh');
  });
});
