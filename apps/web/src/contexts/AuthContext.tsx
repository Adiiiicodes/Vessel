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

// The cookie the Next middleware gates on is written by `setToken` and cleared
// by `removeToken` (see @/lib/api-client), not by a second pair of helpers
// here. Keeping them apart is how the api-client's 401 path came to clear
// localStorage and leave the cookie standing: /login then bounced to
// /dashboard, whose first request 401'd back to /login — the T079 redirect
// loop. The AUDIT-014 note travels with them: the cookie is written from JS so
// it cannot be HttpOnly, and the real fix is still a Next Route Handler that
// sets it server-side.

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
        setState({ user: null, token: null, isLoading: false, isAuthenticated: false });
      });
  }, []);

  const login = useCallback(async (email: string, password: string): Promise<void> => {
    const data = await api.post<AuthResponse>('/auth/login', { email, password });
    const normalized = normalizeUser(data.user);

    setToken(data.token);
    setStoredUser(normalized);

    setState({ user: normalized, token: data.token, isLoading: false, isAuthenticated: true });
  }, []);

  const register = useCallback(
    async (email: string, username: string, password: string): Promise<void> => {
      const data = await api.post<AuthResponse>('/auth/register', { email, username, password });
      const normalized = normalizeUser(data.user);

      setToken(data.token);
      setStoredUser(normalized);

      setState({ user: normalized, token: data.token, isLoading: false, isAuthenticated: true });
    },
    [],
  );

  const logout = useCallback((): void => {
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
