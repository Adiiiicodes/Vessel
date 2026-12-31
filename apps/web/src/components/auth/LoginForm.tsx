'use client';

import { useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';

import { useAuth } from '@/contexts/AuthContext';
import { isApiError } from '@/lib/api-client';
import { Button } from '@/components/ui/button';

export function LoginForm() {
  const searchParams = useSearchParams();
  const prefillEmail = searchParams.get('email') ?? '';
  const notice = searchParams.get('notice');

  const [email, setEmail] = useState(prefillEmail);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();

  const { login } = useAuth();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);

    try {
      await login(email, password);
        try {
        router.replace('/dashboard' as never);
      } catch {
        // Fallback to full navigation if router is unavailable
        window.location.href = '/dashboard';
      }
    } catch (err: unknown) {
      if (isApiError(err)) {
        setError(err.error);
      } else {
        setError(err instanceof Error ? err.message : 'Login failed');
      }
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {notice && !error && (
        <p className="rounded-xl bg-vessel-warn/10 px-4 py-3 text-sm text-vessel-warn">
          {notice}
        </p>
      )}

      {/* `role="alert"` so a refusal is announced, and so the browser suite has
          something to find that is not a colour. */}
      {error && (
        <p
          role="alert"
          className="rounded-xl bg-vessel-danger/10 px-4 py-3 text-sm text-vessel-danger"
        >
          {error}
        </p>
      )}

      <div className="space-y-1.5">
        <label htmlFor="email" className="field-label">
          Email
        </label>
        <input
          id="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          disabled={isLoading}
          className="field"
        />
      </div>

      <div className="space-y-1.5">
        <label htmlFor="password" className="field-label">
          Password
        </label>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          disabled={isLoading}
          className="field"
        />
      </div>

      <Button type="submit" size="lg" busy={isLoading} className="w-full">
        {isLoading ? 'Signing in…' : 'Sign in'}
      </Button>
    </form>
  );
}
