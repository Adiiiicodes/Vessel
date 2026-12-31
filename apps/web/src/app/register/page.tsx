import Link from 'next/link';

import { AuthShell } from '@/components/auth/auth-shell';
import { RegisterForm } from '@/components/auth/RegisterForm';

export default function RegisterPage() {
  return (
    <AuthShell
      title="Create your account"
      aside={
        <>
          Already have one?{' '}
          <Link
            href="/login"
            className="rounded font-semibold text-vessel-accent underline-offset-4 hover:underline"
          >
            Sign in here
          </Link>
        </>
      }
      statement="Open a workspace."
      detail="Start one from a template, a brief or a repository. The container is running by the time the editor has finished loading."
    >
      <RegisterForm />
    </AuthShell>
  );
}
