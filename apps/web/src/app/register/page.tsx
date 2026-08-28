import { RegisterForm } from '@/components/auth/RegisterForm'
import Link from 'next/link'

export default function RegisterPage() {
  return (
    <div
      className="relative min-h-screen flex items-center justify-center px-4 py-10"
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
            Create your account
          </h2>
          <p
            className="mt-2 text-sm text-vessel-muted"
            style={{ fontFamily: 'var(--font-dm-sans)' }}
          >
            Already have one?{' '}
            <Link
              href="/login"
              className="font-medium text-vessel-accent hover:text-vessel-accent/80 transition-colors"
            >
              Sign in here
            </Link>
          </p>
        </div>
        <RegisterForm />
      </div>
    </div>
  )
}
