'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';

import type { AuthResponse, User } from '@/types/user';

import {
  api,
  getToken,
  getStoredUser,
  isApiError,
  removeToken,
  setStoredUser,
  setToken,
} from '@/lib/api-client';
import { API_BASE_URL } from '@/lib/constants';

interface AuthState {
  user: User | null;
  token: string | null;
  isLoading: boolean;
  isAuthenticated: boolean;
}

interface AuthContextType extends AuthState {
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, username: string, password: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// The cookie the Next middleware gates on is written by `setToken` and cleared
// by `removeToken` (see @/lib/api-client), not by a second pair of helpers
// here. Keeping them apart is how the api-client's 401 path came to clear
// localStorage and leave the cookie standing: /login then bounced to
// /dashboard, whose first request 401'd back to /login — the T079 redirect
// loop. The AUDIT-014 note travels with them: the cookie is written from JS so
// it cannot be HttpOnly, and the real fix is still a Next Route Handler that
// sets it server-side.

/**
 * Normalise the auth service's user onto the shape the app reads.
 *
 * Two fields, and neither is cosmetic. `id` because some responses say `userId`
 * and every component says `id`. `username` because authd sends `handle` and
 * NOTHING sends `username` — the avatar strip, the dashboard header and the
 * notepad's author label all read `user.username`, so before this they rendered
 * `undefined` for every signed-in user. `handle` is preferred over `name`
 * deliberately: the hub labels presence, locks and cursors with the handle, and
 * a user whose avatar says "Ada Lovelace" while the lock badge says
 * "ada-1787_7618ac" is two people as far as anybody reading the screen knows.
 */
function normalizeUser(raw: User): User {
  return {
    ...raw,
    id: raw.userId ?? raw.id,
    username: raw.username || raw.handle || raw.name || raw.email || 'unknown',
  };
}

/**
 * The access token, from wherever this response put it.
 *
 * THIS IS THE BUG T081 FOUND. `AuthResponse` declared `{message, token, user}`
 * — the shape of the TypeScript auth implementation deleted in T059 — while the
 * Go service that replaced it answers `{user, tokens:{accessToken, refreshToken,
 * expiresIn}}`. `setToken(data.token)` therefore wrote the STRING "undefined"
 * into localStorage and into the `vessel-token` cookie the middleware gates on.
 * The result was a login that looked like it worked: the form navigated to
 * /dashboard, the middleware saw a cookie and let it through, and the first API
 * call 401'd — so the user landed back on /login with no error to read. It
 * type-checked because `token` was declared and `undefined` is assignable to a
 * `string` parameter under no `exactOptionalPropertyTypes`.
 *
 * Throwing is the point. A session with no token is not a partial success to be
 * carried into the app; it is a failure the form can show.
 */
function accessTokenOf(data: AuthResponse): string {
  const token = data.tokens?.accessToken ?? data.token;
  if (!token) {
    throw {
      error: 'The sign-in response carried no access token',
      status: 500,
    };
  }
  return token;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    user: null,
    token: null,
    isLoading: true,
    isAuthenticated: false,
  });

  // On mount: restore session from localStorage, then validate with the backend.
  useEffect(() => {
    const stored = getToken();

    if (!stored) {
      setState((prev) => ({ ...prev, isLoading: false }));
      return;
    }

    // Optimistically restore from cache while network round-trip completes.
    const cached = getStoredUser();
    if (cached) {
      setState({ user: cached, token: stored, isLoading: true, isAuthenticated: true });
    }

    api
      .get<{ user: User }>('/auth/me')
      .then(({ user }) => {
        const normalized = normalizeUser(user);
        setStoredUser(normalized);
        setState({ user: normalized, token: stored, isLoading: false, isAuthenticated: true });
      })
      .catch((err: unknown) => {
        // Only a 401 means the session is gone. A network error or a 5xx (the
        // API restarting) keeps the cached user rather than signing them out.
        if (isApiError(err) && err.status === 401) {
          removeToken();
          setState({ user: null, token: null, isLoading: false, isAuthenticated: false });
          return;
        }
        const user = getStoredUser();
        setState({ user, token: stored, isLoading: false, isAuthenticated: Boolean(user) });
      });
  }, []);

  const login = useCallback(async (email: string, password: string): Promise<void> => {
    const data = await api.post<AuthResponse>('/auth/login', { email, password });
    const token = accessTokenOf(data);
    const normalized = normalizeUser(data.user);

    setToken(token);
    setStoredUser(normalized);

    setState({ user: normalized, token, isLoading: false, isAuthenticated: true });
  }, []);

  const register = useCallback(
    async (email: string, username: string, password: string): Promise<void> => {
      // `name`, not `username`: authd's schema requires `name` and rejects a
      // body without it with a 400 naming the field. The handle it shows the
      // rest of the platform is derived server-side from the email and the new
      // user id, so there is nothing to send for it.
      const data = await api.post<AuthResponse>('/auth/register', {
        email,
        name: username,
        password,
      });
      const token = accessTokenOf(data);
      const normalized = normalizeUser(data.user);

      setToken(token);
      setStoredUser(normalized);

      setState({ user: normalized, token, isLoading: false, isAuthenticated: true });
    },
    [],
  );

  const logout = useCallback((): void => {
    // The refresh cookie is HttpOnly, so only the server can clear it. Read the
    // bearer first: authd identifies the session from it when the cookie is gone.
    const token = getToken();
    // keepalive lets the request finish while the page navigates away.
    void fetch(`${API_BASE_URL}/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    }).catch(() => {});
    removeToken();
    setState({ user: null, token: null, isLoading: false, isAuthenticated: false });

    if (typeof window !== 'undefined') {
      window.location.href = '/';
    }
  }, []);

  return (
    <AuthContext.Provider value={{ ...state, login, register, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextType {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
