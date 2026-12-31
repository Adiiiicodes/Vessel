'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

import { useAuth } from '@/contexts/AuthContext';
import { isApiError } from '@/lib/api-client';
import { Button } from '@/components/ui/button';

export function RegisterForm() {
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();

  const { register } = useAuth();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (username.length < 3 || username.length > 30) {
      setError('Username must be 3–30 characters');
      return;
    }

    if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
      setError('Username can only contain letters, numbers, underscores, and hyphens');
      return;
    }

    if (password.length < 8) {
      setError('Password must be at least 8 characters');
      return;
    }

    if (password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    setIsLoading(true);

    try {
      await register(email, username, password);
      try {
        router.replace('/dashboard' as never);
      } catch {
        window.location.href = '/dashboard';
      }
    } catch (err: unknown) {
      if (isApiError(err)) {
        setError(err.error);
      } else {
        setError(err instanceof Error ? err.message : 'Registration failed');
      }
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {error && (
        <p
          role="alert"
          className="rounded-xl bg-vessel-danger/10 px-4 py-3 text-sm text-vessel-danger"
        >
          {error}
        </p>
      )}

      <div className="space-y-1.5">
        <label htmlFor="username" className="field-label">
          Username
        </label>
        <input
          id="username"
          type="text"
          autoComplete="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          required
          disabled={isLoading}
          aria-describedby="username-hint"
          className="field"
        />
        <p id="username-hint" className="text-xs text-vessel-muted">
          3 to 30 characters: letters, numbers, underscores and hyphens.
        </p>
      </div>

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
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          disabled={isLoading}
          className="field"
        />
      </div>

      <div className="space-y-1.5">
        <label htmlFor="confirmPassword" className="field-label">
          Confirm password
        </label>
        <input
          id="confirmPassword"
          type="password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          required
          disabled={isLoading}
          className="field"
        />
      </div>

      <Button type="submit" size="lg" busy={isLoading} className="!mt-7 w-full">
        {isLoading ? 'Creating account…' : 'Create account'}
      </Button>
    </form>
  );
}
