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
  removeToken,
  setStoredUser,
  setToken,
} from '@/lib/api-client';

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

/**
 * Syncs the JWT to a cookie so Next.js middleware can read it server-side.
 *
 * NOTE on AUDIT-014: this cookie is set from JS, so it cannot be HttpOnly
 * here. The proper long-term fix is to issue the cookie from a Next.js Route
 * Handler (`/api/auth/login` server-side proxy) so we can set
 * `HttpOnly; Secure; SameSite=Strict` and drop localStorage entirely.
 * In the meantime we add `Secure` (sent only over HTTPS) and keep
 * `SameSite=Strict` to block cross-origin sends.
 */
function setCookieToken(token: string): void {
  // max-age=604800 matches the backend JWT_EXPIRES_IN of 7 days (7 × 86 400 s)
  // Secure flag is only applied when served over HTTPS so dev (http://localhost)
  // still works.
  const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const secure = isHttps ? '; Secure' : '';
  document.cookie = `vessel-token=${token}; path=/; max-age=604800; SameSite=Strict${secure}`;
}

function clearCookieToken(): void {
  const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const secure = isHttps ? '; Secure' : '';
  document.cookie = `vessel-token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Strict${secure}`;
}

/** Normalise the backend user shape — backend returns `userId`, we expose `id`. */
function normalizeUser(raw: User): User {
  return { ...raw, id: raw.userId ?? raw.id };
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
      .catch(() => {
        removeToken();
        clearCookieToken();
        setState({ user: null, token: null, isLoading: false, isAuthenticated: false });
      });
  }, []);

  const login = useCallback(async (email: string, password: string): Promise<void> => {
    const data = await api.post<AuthResponse>('/auth/login', { email, password });
    const normalized = normalizeUser(data.user);

    setToken(data.token);
    setStoredUser(normalized);
    setCookieToken(data.token);

    setState({ user: normalized, token: data.token, isLoading: false, isAuthenticated: true });
  }, []);

  const register = useCallback(
    async (email: string, username: string, password: string): Promise<void> => {
      const data = await api.post<AuthResponse>('/auth/register', { email, username, password });
      const normalized = normalizeUser(data.user);

      setToken(data.token);
      setStoredUser(normalized);
      setCookieToken(data.token);

      setState({ user: normalized, token: data.token, isLoading: false, isAuthenticated: true });
    },
    [],
  );

  const logout = useCallback((): void => {
    removeToken();
    clearCookieToken();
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
