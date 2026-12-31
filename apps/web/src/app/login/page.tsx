import { Suspense } from 'react';
import Link from 'next/link';

import { AuthShell } from '@/components/auth/auth-shell';
import { LoginForm } from '@/components/auth/LoginForm';

export default function LoginPage() {
  return (
    <AuthShell
      title="Sign in to your account"
      aside={
        <>
          New to Vessel?{' '}
          <Link
            href="/register"
            className="rounded font-semibold text-vessel-accent underline-offset-4 hover:underline"
          >
            Create an account
          </Link>
        </>
      }
      statement="Right where you left it."
      detail="A workspace you leave is stopped, not thrown away. It resumes with your files, your installed packages and your history."
    >
      <Suspense fallback={<div className="skeleton h-64" />}>
        <LoginForm />
      </Suspense>
    </AuthShell>
  );
}
