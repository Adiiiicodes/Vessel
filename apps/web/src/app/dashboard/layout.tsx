'use client';

/**
 * The chrome around the dashboard: the wordmark, who you are signed in as, and
 * the way out.
 *
 * The mark is the inline `VesselWordmark` rather than `<Image src="/images/…">`.
 * The previous header fetched an SVG file for a nine-element logo, which cost a
 * round trip and rendered after the header it belongs to.
 */

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

import { useAuth } from '@/contexts/AuthContext';
import { VesselWordmark } from '@/components/brand/wordmark';
import { Spinner } from '@/components/spinner';

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, isLoading, user, logout } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.replace('/');
    }
  }, [isLoading, isAuthenticated, router]);

  if (isLoading) {
    return (
      <div className="flex h-dvh items-center justify-center bg-vessel-bg">
        <Spinner className="size-8" />
      </div>
    );
  }

  if (!isAuthenticated) return null;

  return (
    <div className="flex h-dvh flex-col bg-vessel-bg">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-vessel-line bg-vessel-raised px-6 py-3">
        <VesselWordmark gradientId="vessel-dashboard-hull" />

        <div className="flex items-center gap-4">
          <div className="text-right">
            <p className="font-dm-sans text-sm font-medium text-vessel-text">
              {user?.username}
            </p>
            <p className="font-dm-mono text-xs text-vessel-muted">{user?.email}</p>
          </div>
          <button
            type="button"
            onClick={logout}
            className="rounded-lg border border-vessel-line bg-vessel-elevated px-3 py-1.5 font-dm-sans text-sm font-medium text-vessel-muted transition-colors hover:text-vessel-text"
          >
            Sign out
          </button>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto">{children}</main>
    </div>
  );
}
