'use client';

import { useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';

import { Loader2 } from 'lucide-react';

import { useAuth } from '@/contexts/AuthContext';
import { isApiError } from '@/lib/api-client';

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
    <div
      className="w-full rounded-2xl p-6"
      style={{
        background: 'var(--vessel-raised)',
        border: '1px solid rgba(255,255,255,0.07)',
        boxShadow: '0 0 40px rgba(0,229,255,0.04)',
      }}
    >
      <form onSubmit={handleSubmit} className="space-y-5">
        {notice && !error && (
          <div
            className="rounded-lg px-4 py-3 text-sm text-amber-400"
            style={{
              background: 'rgba(245,158,11,0.08)',
              border: '1px solid rgba(245,158,11,0.25)',
            }}
          >
            {notice}
          </div>
        )}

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
            style={{
              background: 'var(--vessel-elevated)',
              border: '1px solid rgba(255,255,255,0.07)',
              fontFamily: 'var(--font-dm-sans)',
            }}
            onFocus={(e) => {
              e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)'
              e.currentTarget.style.boxShadow = '0 0 0 3px rgba(0,229,255,0.08)'
            }}
            onBlur={(e) => {
              e.currentTarget.style.borderColor = 'rgba(255,255,255,0.07)'
              e.currentTarget.style.boxShadow = 'none'
            }}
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
            style={{
              background: 'var(--vessel-elevated)',
              border: '1px solid rgba(255,255,255,0.07)',
              fontFamily: 'var(--font-dm-sans)',
            }}
            onFocus={(e) => {
              e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)'
              e.currentTarget.style.boxShadow = '0 0 0 3px rgba(0,229,255,0.08)'
            }}
            onBlur={(e) => {
              e.currentTarget.style.borderColor = 'rgba(255,255,255,0.07)'
              e.currentTarget.style.boxShadow = 'none'
            }}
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
              Signing in...
            </span>
          ) : (
            'Sign In'
          )}
        </button>
      </form>
    </div>
  )
}
