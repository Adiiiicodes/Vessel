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
 * `/workspaces`, `/teams/:id`) — API_BASE_URL is the edge origin and carries no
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
  /**
   * ALWAYS a string, and always safe to hand to React.
   *
   * This API answers `{error: {code, message, details}}` — an OBJECT — and the
   * old client assigned `data?.error` straight through. Every form that renders
   * `err.error` (the login form, the register form, every dashboard toast) then
   * threw *Objects are not valid as a React child* and took the page down with
   * it. That was the second half of the dashboard's "Critical Error" screen.
   */
  error: string;
  status: number;
  /** The machine-readable code, when the body carried one. */
  code?: string;
  /** Field-level validation messages, flattened for display. */
  fields?: string[];
}

/** Every error body this platform is known to produce. */
interface ErrorBody {
  error?: string | { code?: string; message?: string; details?: unknown };
  message?: string;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Flatten `details.errors[]` — the TypeBox/AJV validation shape — into lines.
 *
 * `{"field": "/name", "message": "must NOT have fewer than 3 characters"}`
 * becomes `name: must NOT have fewer than 3 characters`, which is the only part
 * of a 400 a user can act on.
 */
function fieldsOf(details: unknown): string[] | undefined {
  if (typeof details !== 'object' || details === null) return undefined;
  const errors = (details as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return undefined;
  const lines = errors
    .map((entry) => {
      if (typeof entry !== 'object' || entry === null) return null;
      const { field, message } = entry as { field?: unknown; message?: unknown };
      const text = stringOrNull(message);
      if (!text) return null;
      const name = stringOrNull(field)?.replace(/^\//, '');
      return name ? `${name}: ${text}` : text;
    })
    .filter((line): line is string => line !== null);
  return lines.length ? lines : undefined;
}

/**
 * Turn ANY error body into an ApiError whose `error` is a string.
 *
 * Three shapes are live in this deployment and all three arrive here:
 *
 *   {"error": {"code": "UNAUTHORIZED", "message": "Invalid email or password"}}
 *       the TypeScript API and the Go auth service — the common case.
 *   {"error": "unsupported_template", "message": "Only 'web-blank' is …"}
 *       the dev routes: `error` is the CODE and `message` is the prose, so the
 *       prose wins and the code is kept beside it.
 *   {"error": "token expired"}
 *       a bare string, which is what every unit test in this file sends.
 *
 * A body that says nothing still yields a sentence, because "Request failed"
 * beside a status code is more use to somebody reading a toast than `[object
 * Object]` or an empty string.
 */
export function toApiError(status: number, data: unknown): ApiError {
  const body = (typeof data === 'object' && data !== null ? data : {}) as ErrorBody;
  const nested = typeof body.error === 'object' && body.error !== null ? body.error : null;

  const message =
    stringOrNull(nested?.message) ??
    stringOrNull(body.message) ??
    stringOrNull(body.error) ??
    `Request failed (HTTP ${status})`;

  // When `error` is a string AND a separate `message` exists, the string is the
  // code — that is the dev routes' shape, and it is the only case where both
  // fields are populated at once.
  const code =
    stringOrNull(nested?.code) ??
    (stringOrNull(body.message) ? stringOrNull(body.error) : null) ??
    undefined;

  const fields = fieldsOf(nested?.details);

  return {
    error: message,
    status,
    ...(code ? { code } : {}),
    ...(fields ? { fields } : {}),
  };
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
    // THE REFRESH COOKIE ONLY EXISTS IF THIS IS HERE.
    //
    // `POST /auth/login` answers `Set-Cookie: refreshToken=…; Path=/auth;
    // HttpOnly; SameSite=Lax`, and a `fetch` with the default
    // `credentials: 'same-origin'` DROPS a Set-Cookie on a cross-ORIGIN
    // response. The app is `app.vessel.localhost` and the API is
    // `api.vessel.localhost`, so every login threw the cookie away and
    // `refreshSession()` — which has always sent `credentials: 'include'` —
    // had nothing to exchange. Every session therefore ended hard at the
    // access token's one hour, mid-edit, with no way back but a new password.
    //
    // Safe on every route: the edge answers `/auth/*` and the API answers its
    // own routes with `Access-Control-Allow-Credentials: true` and an explicit
    // `Access-Control-Allow-Origin` (never `*`, which the credentialed mode
    // forbids). The two hosts are same-SITE under `vessel.localhost`, so the
    // cookie's `SameSite=Lax` is satisfied, and its `Path=/auth` scope means it
    // is never attached to `/teams` or `/workspaces` regardless.
    credentials: 'include',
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
  const data = (await res.json().catch(() => null)) as T | null;

  if (!res.ok) {
    throw toApiError(res.status, data);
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


// ── Source control (T109) ────────────────────────────────────────────────────
//
// A PUSH IS THE ONE CALL WHOSE FAILURE BODY MATTERS MORE THAN ITS STATUS.
// `SECRET_DETECTED` carries a `findings` array of `{path, line, rule, preview}`
// that the panel renders as a blocking list with a "reveal in editor" action per
// row, and `ApiError` is a flat `{error, status, code?, fields?}` — by the time
// `toApiError` has run, the list is gone.
//
// So this does its own fetch rather than going through `request()`, and it is a
// NEW export rather than a change to `toApiError`: that function's own tests
// assert its result with `toEqual`, so adding a field to it would break five
// tests to serve one caller. What is duplicated here is the Authorization
// header and the one-refresh retry — twenty lines — and what is not duplicated
// is the session-ending 401 path, which `refreshSession` and `removeToken`
// already provide.

/** One thing the pre-push scan found. `preview` is REDACTED server-side. */
export interface ScmFinding {
  path: string;
  line: number;
  rule: string;
  preview: string;
}

/** A push that happened. */
export interface ScmPushResult {
  workspaceId: string;
  remote: string;
  branch: string;
  remoteRef: string;
  sha: string;
  forced: boolean;
  /** How many changed files the pre-push scan read. */
  scanned: number;
}

/**
 * A push that did not happen, with the reason kept whole.
 *
 * An Error subclass rather than a rejected plain object (which is what
 * `request()` throws) because the panel needs `instanceof` to tell a refusal
 * from a network failure, and because `findings` has to survive.
 */
export class ScmPushError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly findings: ScmFinding[] = [],
  ) {
    super(message);
    this.name = 'ScmPushError';
  }
}

/** What this deployment and this caller can do, asked without pushing. */
export interface ScmCapabilities {
  /** Whether the DEPLOYMENT has a GitHub App at all. */
  pushConfigured: boolean;
  /** Whether THIS user may push this workspace (owner-only). */
  canPush: boolean;
  secretScan: string;
}

async function scmFetch(path: string, init: RequestInit, retry = true): Promise<Response> {
  const token = getToken();
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  // ONE refresh, then one retry — the same rule `request()` follows, for the
  // same reason: the common 401 is an hour-old tab that is still entitled to a
  // new token, and a push lost to it is a push somebody has to think about again.
  if (res.status === 401 && retry) {
    const refreshed = await refreshSession();
    if (refreshed) return scmFetch(path, init, false);
  }
  return res;
}

export async function getScmCapabilities(workspaceId: string): Promise<ScmCapabilities> {
  const res = await scmFetch(`/workspaces/${workspaceId}/scm`, { method: 'GET' });
  if (!res.ok) {
    throw new ScmPushError(res.status, 'SCM_UNAVAILABLE', `Request failed (HTTP ${res.status})`);
  }
  return (await res.json()) as ScmCapabilities;
}

/**
 * Push the workspace.
 *
 * Every non-2xx becomes a {@link ScmPushError} carrying the server's own `code`
 * — `SECRET_DETECTED`, `GITHUB_NOT_CONFIGURED`, `NOT_WORKSPACE_OWNER`,
 * `NO_REMOTE` — because each one wants different words in front of the user and
 * a status code alone cannot tell them apart.
 */
export async function pushWorkspace(
  workspaceId: string,
  body: { remote?: string; branch?: string } = {},
): Promise<ScmPushResult> {
  const res = await scmFetch(`/workspaces/${workspaceId}/scm/push`, {
    method: 'POST',
    body: JSON.stringify(body),
  });

  const parsed: unknown = await res.json().catch(() => null);

  if (res.ok) return parsed as ScmPushResult;

  const envelope =
    typeof parsed === 'object' && parsed !== null
      ? ((parsed as { error?: unknown }).error ?? null)
      : null;
  if (typeof envelope === 'object' && envelope !== null) {
    const e = envelope as { code?: string; message?: string; findings?: ScmFinding[] };
    throw new ScmPushError(
      res.status,
      e.code ?? 'PUSH_FAILED',
      e.message ?? `Push failed (HTTP ${res.status})`,
      Array.isArray(e.findings) ? e.findings : [],
    );
  }
  throw new ScmPushError(
    res.status,
    typeof envelope === 'string' ? envelope : 'PUSH_FAILED',
    `Push failed (HTTP ${res.status})`,
  );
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
