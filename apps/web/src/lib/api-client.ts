/**
 * Shared API client with automatic access-token management.
 *
 * - Reads/writes the access token to localStorage under 'vessel-token'
 * - Automatically attaches the Authorization header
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

// ── Token Management ─────────────────────────────────────────────────

export const getToken = (): string | null => {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(TOKEN_KEY);
};

export const setToken = (token: string): void => {
  localStorage.setItem(TOKEN_KEY, token);
};

export const removeToken = (): void => {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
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

async function request<T>(
  endpoint: string,
  options: RequestInit = {},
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

  // Handle 401 — token expired
  if (res.status === 401) {
    removeToken();
    if (typeof window !== 'undefined') {
      window.location.href = '/';
    }
    throw { error: 'Session expired', status: 401 } satisfies ApiError;
  }

  const data = await res.json();

  if (!res.ok) {
    throw {
      error: data.error || data.message || 'Request failed',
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
 * Returns the new access token, or null when the session is genuinely over.
 */
export async function refreshSession(): Promise<string | null> {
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
