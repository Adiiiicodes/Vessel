import { Suspense } from 'react';

import { LoginForm } from '@/components/auth/LoginForm'
import Link from 'next/link'

export default function LoginPage() {
  return (
    <div
      className="relative min-h-screen flex items-center justify-center px-4"
      style={{ background: 'var(--vessel-bg)' }}
    >
      {/* Subtle grid */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0"
        style={{
          backgroundImage:
            'linear-gradient(rgba(0,229,255,0.03) 1px, transparent 1px), linear-gradient(90deg, rgba(0,229,255,0.03) 1px, transparent 1px)',
          backgroundSize: '60px 60px',
        }}
      />
      {/* Radial glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            'radial-gradient(ellipse 60% 40% at 50% -5%, rgba(0,229,255,0.07) 0%, transparent 70%)',
        }}
      />
      <div className="relative z-10 w-full max-w-md space-y-6">
        <div className="text-center">
          <h2
            className="text-3xl font-bold text-vessel-text"
            style={{ fontFamily: 'var(--font-syne)' }}
          >
            Sign in to your account
          </h2>
          <p
            className="mt-2 text-sm text-vessel-muted"
            style={{ fontFamily: 'var(--font-dm-sans)' }}
          >
            No account?{' '}
            <Link
              href="/register"
              className="font-medium text-vessel-accent hover:text-vessel-accent/80 transition-colors"
            >
              Create one here
            </Link>
          </p>
        </div>
        <Suspense fallback={<div className="h-64 rounded-2xl animate-pulse bg-vessel-raised" />}>
          <LoginForm />
        </Suspense>
      </div>
    </div>
  )
}
