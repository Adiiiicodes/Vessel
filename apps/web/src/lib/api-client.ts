/**
 * Shared API client with automatic access-token management.
 *
 * - Reads/writes the access token to localStorage under 'vessel-token'
 * - Mirrors it into the `vessel-token` cookie the Next middleware gates on
 * - Automatically attaches the Authorization header
 * - Refreshes an expired session once, then ends it cleanly
 * - Provides typed request helpers
 *
 * Every path passed to these helpers is an API route as-is (`/auth/login`,
 * `/projects`, `/teams/:id`) — API_BASE_URL is the edge origin and carries no
 * prefix. See src/lib/constants.ts.
 */

import type { User } from '@/types/user';

import { API_BASE_URL } from './constants';

const TOKEN_KEY = 'vessel-token';
const USER_KEY = 'vessel-user';

/**
 * The cookie `src/middleware.ts` reads to decide whether a route is allowed.
 * It is the SAME name as the localStorage key on purpose: they are two copies
 * of one fact, and the whole point of the helpers below is that nothing may
 * write one without writing the other.
 */
const TOKEN_COOKIE = 'vessel-token';

/** max-age of the mirrored cookie: 7 days, the access token's own lifetime. */
const TOKEN_COOKIE_MAX_AGE = 604800;

/** Where a dead session lands. The middleware sends protected routes here too. */
const LOGIN_PATH = '/login';

// ── Token Management ─────────────────────────────────────────────────

export const getToken = (): string | null => {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(TOKEN_KEY);
};

/**
 * Cookie attributes that must be REPEATED on the clear, or the browser writes a
 * second cookie beside the first instead of overwriting it. `Secure` only over
 * https so dev on plain http still works.
 */
const cookieAttributes = (): string => {
  const isHttps =
    typeof window !== 'undefined' && window.location.protocol === 'https:';
  return `path=/; SameSite=Strict${isHttps ? '; Secure' : ''}`;
};

/**
 * Mirror the access token into the middleware's cookie.
 *
 * AUDIT-014 still stands: this cookie is written from JS so it cannot be
 * HttpOnly, and the long-term fix is a Next Route Handler that sets it
 * server-side. What it must never be again is written from somewhere the token
 * is not, which is why it lives next to `setToken` rather than in AuthContext.
 */
export const setSessionCookie = (token: string): void => {
  if (typeof document === 'undefined') return;
  document.cookie = `${TOKEN_COOKIE}=${token}; max-age=${TOKEN_COOKIE_MAX_AGE}; ${cookieAttributes()}`;
};

export const clearSessionCookie = (): void => {
  if (typeof document === 'undefined') return;
  document.cookie = `${TOKEN_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; ${cookieAttributes()}`;
};

export const setToken = (token: string): void => {
  localStorage.setItem(TOKEN_KEY, token);
  setSessionCookie(token);
};

/**
 * Drop the whole client-side session.
 *
 * Both halves, always. Clearing localStorage alone left the middleware's cookie
 * behind, and the middleware only checks that the cookie EXISTS: /login then
 * bounced to /dashboard, /dashboard's first API call 401'd and bounced back to
 * /login, forever. That was the redirect loop.
 *
 * The refresh cookie is not touched here because it cannot be: it is HttpOnly.
 * See `endSession()`.
 */
export const removeToken = (): void => {
  if (typeof window !== 'undefined') {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }
  clearSessionCookie();
};

export const getStoredUser = (): User | null => {
  if (typeof window === 'undefined') return null;
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

export const setStoredUser = (user: User): void => {
  localStorage.setItem(USER_KEY, JSON.stringify(user));
};

// ── Fetch Wrapper ────────────────────────────────────────────────────

export interface ApiError {
  error: string;
  status: number;
}

export const isApiError = (error: unknown): error is ApiError => {
  return (
    typeof error === 'object' &&
    error !== null &&
    'error' in error &&
    'status' in error
  );
};

/**
 * The one place this module navigates.
 *
 * It is a property on an object rather than a bare statement so that the
 * redirect is observable: `window.location` is [LegacyUnforgeable] in the DOM
 * spec, so under jsdom it can be neither replaced nor spied on, and a test that
 * cannot see the redirect cannot prove there is exactly one of them.
 */
export const sessionNavigation = {
  toLogin(): void {
    if (typeof window !== 'undefined') {
      window.location.href = LOGIN_PATH;
    }
  },
};

/**
 * Endpoints where 401 means "those credentials are wrong", not "your session
 * expired". Refreshing on these would answer a bad password by rotating the
 * session and bouncing to /login with `Session expired` — hiding the real error.
 */
const UNAUTHENTICATED_ENDPOINTS = [
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/logout',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/verify-email',
  '/auth/send-otp',
  '/auth/resend-otp',
];

const coversSession = (endpoint: string): boolean =>
  !UNAUTHENTICATED_ENDPOINTS.some(
    (path) => endpoint === path || endpoint.startsWith(`${path}?`),
  );

/**
 * Re-entrancy guard for `endSession`. Module-level and never reset: once the
 * page is on its way to /login, every other in-flight request that 401s must
 * fall through silently rather than fire a second logout and a second
 * navigation.
 */
let sessionEnding = false;

/** The single in-flight refresh, shared by every 401 that arrives while it runs. */
let refreshInFlight: Promise<string | null> | null = null;

/**
 * End the session: clear what JS can clear, ask the server to clear what it
 * cannot, then go to /login exactly once.
 */
async function endSession(): Promise<void> {
  if (sessionEnding) return;
  sessionEnding = true;

  // Read before clearing: authd identifies the session to revoke from the
  // bearer when the refresh cookie is missing.
  const token = getToken();
  removeToken();

  // The refresh token is HttpOnly and scoped to /auth (docs/specs/auth.md § 1
  // "Transport"), so JavaScript cannot delete it and only the server can —
  // `clearCookie` on logout repeats path + secure + sameSite for exactly this.
  // Leaving it behind is what let the next page load silently resurrect a
  // session the user had just been thrown out of.
  try {
    await fetch(`${API_BASE_URL}/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
  } catch {
    // Offline, CORS, a 500 — none of it changes what happens next. The local
    // session is already gone and the user still has to be sent to /login.
  }

  sessionNavigation.toLogin();
}

async function request<T>(
  endpoint: string,
  options: RequestInit = {},
  /** False on the retry, so one 401 can never become an infinite refresh loop. */
  allowRefresh = true,
): Promise<T> {
  const token = getToken();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE_URL}${endpoint}`, {
    ...options,
    headers,
  });

  // Handle 401 — the access token is expired, revoked, or was never valid.
  //
  // ONE refresh, then ONE retry, then out. The access token lives an hour and
  // the refresh cookie a week (auth.md § 1), so the overwhelmingly common 401
  // is an hour-old tab that is still perfectly entitled to a new token: tearing
  // the session down on it logged people out mid-edit.
  if (res.status === 401 && coversSession(endpoint)) {
    // `sessionEnding` short-circuits the refresh too: once the page is on its
    // way to /login, a request that 401s on the way out has nothing left to
    // refresh with.
    if (allowRefresh && !sessionEnding) {
      const refreshed = await refreshSession();
      if (refreshed) return request<T>(endpoint, options, false);
    }
    await endSession();
    throw { error: 'Session expired', status: 401 } satisfies ApiError;
  }

  // `.catch` because an error response is not obliged to carry a body — a bare
  // 401 from /auth/login used to fail here with a JSON parse error instead of
  // the message the caller was about to show.
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: string; message?: string })
    | null;

  if (!res.ok) {
    throw {
      error: data?.error || data?.message || 'Request failed',
      status: res.status,
    } satisfies ApiError;
  }

  return data as T;
}

/**
 * Exchange the refresh cookie for a new access token.
 *
 * The refresh token is an HttpOnly cookie scoped to `/auth` (docs/specs/auth.md
 * § 1 "Transport"), so JavaScript cannot read it and must not try to send it:
 * the request carries NO BODY and relies on `credentials: 'include'` to make the
 * browser attach the cookie on this cross-site POST. It also deliberately does
 * not go through `request()` — that helper's 401 path clears the session and
 * navigates, which is the wrong response to a refresh that simply failed.
 *
 * Concurrent callers share one request. Refresh rotates the token and keeps the
 * old one replayable for only 15 s (auth.md § 2); firing three refreshes
 * because three tabs' worth of requests 401'd at once is how a rotation scheme
 * invalidates the session it was meant to extend.
 *
 * Returns the new access token, or null when the session is genuinely over.
 */
export async function refreshSession(): Promise<string | null> {
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async (): Promise<string | null> => {
    try {
      const res = await fetch(`${API_BASE_URL}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) return null;

      const data = (await res.json()) as {
        tokens?: { accessToken?: string };
        accessToken?: string;
      };
      const accessToken = data.tokens?.accessToken ?? data.accessToken ?? null;
      if (accessToken) setToken(accessToken);
      return accessToken;
    } catch {
      return null;
    }
  })();

  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

// ── Typed Helpers ────────────────────────────────────────────────────

export const api = {
  get: <T>(endpoint: string) => request<T>(endpoint),

  post: <T>(endpoint: string, body?: unknown) =>
    request<T>(endpoint, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
    }),

  put: <T>(endpoint: string, body?: unknown) =>
    request<T>(endpoint, {
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    }),

  patch: <T>(endpoint: string, body?: unknown) =>
    request<T>(endpoint, {
      method: 'PATCH',
      body: body ? JSON.stringify(body) : undefined,
    }),

  delete: <T>(endpoint: string) => request<T>(endpoint, { method: 'DELETE' }),
};
