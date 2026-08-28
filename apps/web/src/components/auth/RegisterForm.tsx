'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

import { Loader2 } from 'lucide-react';

import { useAuth } from '@/contexts/AuthContext';
import { isApiError } from '@/lib/api-client';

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

    if (password.length < 6) {
      setError('Password must be at least 6 characters');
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

  const inputStyle = {
    background: 'var(--vessel-elevated)',
    border: '1px solid rgba(255,255,255,0.07)',
    fontFamily: 'var(--font-dm-sans)',
  }

  const handleInputFocus = (e: React.FocusEvent<HTMLInputElement>) => {
    e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)'
    e.currentTarget.style.boxShadow = '0 0 0 3px rgba(0,229,255,0.08)'
  }

  const handleInputBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    e.currentTarget.style.borderColor = 'rgba(255,255,255,0.07)'
    e.currentTarget.style.boxShadow = 'none'
  }

  return (
    <div
      className="w-full rounded-2xl p-6"
      style={{
        background: 'var(--vessel-raised)',
        border: '1px solid rgba(255,255,255,0.07)',
        boxShadow: '0 0 40px rgba(0,229,255,0.04)',
      }}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div
            className="rounded-lg px-4 py-3 text-sm text-red-400"
            style={{
              background: 'rgba(239,68,68,0.08)',
              border: '1px solid rgba(239,68,68,0.25)',
            }}
          >
            {error}
          </div>
        )}

        <div className="space-y-1.5">
          <label
            htmlFor="username"
            className="block text-xs tracking-widest uppercase text-vessel-muted"
            style={{ fontFamily: 'var(--font-dm-mono)' }}
          >
            Username
          </label>
          <input
            id="username"
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
            disabled={isLoading}
            placeholder="3-30 chars, letters/numbers/_/-"
            className="w-full rounded-lg px-3 py-2.5 text-sm text-vessel-text outline-none transition-all
              placeholder:text-vessel-muted/50 disabled:opacity-50"
            style={inputStyle}
            onFocus={handleInputFocus}
            onBlur={handleInputBlur}
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="email"
            className="block text-xs tracking-widest uppercase text-vessel-muted"
            style={{ fontFamily: 'var(--font-dm-mono)' }}
          >
            Email
          </label>
          <input
            id="email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            disabled={isLoading}
            className="w-full rounded-lg px-3 py-2.5 text-sm text-vessel-text outline-none transition-all
              placeholder:text-vessel-muted/50 disabled:opacity-50"
            style={inputStyle}
            onFocus={handleInputFocus}
            onBlur={handleInputBlur}
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="password"
            className="block text-xs tracking-widest uppercase text-vessel-muted"
            style={{ fontFamily: 'var(--font-dm-mono)' }}
          >
            Password
          </label>
          <input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            disabled={isLoading}
            className="w-full rounded-lg px-3 py-2.5 text-sm text-vessel-text outline-none transition-all
              placeholder:text-vessel-muted/50 disabled:opacity-50"
            style={inputStyle}
            onFocus={handleInputFocus}
            onBlur={handleInputBlur}
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="confirmPassword"
            className="block text-xs tracking-widest uppercase text-vessel-muted"
            style={{ fontFamily: 'var(--font-dm-mono)' }}
          >
            Confirm Password
          </label>
          <input
            id="confirmPassword"
            type="password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            required
            disabled={isLoading}
            className="w-full rounded-lg px-3 py-2.5 text-sm text-vessel-text outline-none transition-all
              placeholder:text-vessel-muted/50 disabled:opacity-50"
            style={inputStyle}
            onFocus={handleInputFocus}
            onBlur={handleInputBlur}
          />
        </div>

        <button
          type="submit"
          disabled={isLoading}
          className="w-full rounded-lg py-3 text-sm font-bold transition-all
            hover:brightness-110 hover:-translate-y-0.5 active:translate-y-0 disabled:opacity-50
            disabled:cursor-not-allowed"
          style={{
            background: 'var(--vessel-accent)',
            color: 'var(--vessel-bg)',
            fontFamily: 'var(--font-syne)',
            boxShadow: '0 0 20px rgba(0,229,255,0.2)',
          }}
        >
          {isLoading ? (
            <span className="flex items-center justify-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              Creating account...
            </span>
          ) : (
            'Create Account'
          )}
        </button>
      </form>
    </div>
  )
}
