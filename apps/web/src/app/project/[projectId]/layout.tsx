/**
 * Project layout with authentication guard.
 * Redirects unauthenticated users to the home page.
 */

'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

import { useAuth } from '@/contexts/AuthContext';
import { Spinner } from '@/components/spinner';

export default function ProjectLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { isAuthenticated, isLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.replace('/');
    }
  }, [isLoading, isAuthenticated, router]);

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center bg-vessel-bg">
        <Spinner className="size-8" />
      </div>
    );
  }

  if (!isAuthenticated) return null;

  return <div className="h-full overflow-y-hidden">{children}</div>;
}
