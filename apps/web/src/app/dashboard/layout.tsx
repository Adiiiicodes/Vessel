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
import Link from 'next/link';
import { useRouter } from 'next/navigation';

import { motion } from 'motion/react';

import { useAuth } from '@/contexts/AuthContext';
import { VesselWordmark } from '@/components/brand/wordmark';
import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';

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
      <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-vessel-line px-6">
        <VesselWordmark />

        <div className="flex min-w-0 items-center gap-4">
          <div className="min-w-0 text-right">
            <p className="truncate text-sm font-medium text-vessel-text">{user?.username}</p>
            <p className="truncate text-xs text-vessel-muted">{user?.email}</p>
          </div>
          <Button variant="ghost" size="sm" asChild>
            <Link href="/usage">Usage</Link>
          </Button>
          <Button variant="ghost" size="sm" onClick={logout}>
            Sign out
          </Button>
        </div>
      </header>

      {/* `layoutScroll`: the scope pill on the page glides between rows, and a
          switch can shorten the page and so move this scroller. Telling `motion`
          about the scroll offset keeps the glide starting from the right row. */}
      <motion.main layoutScroll className="flex-1 overflow-y-auto">
        {children}
      </motion.main>
    </div>
  );
}
