'use client';

import { useEffect } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';

import { useAuth } from '@/contexts/AuthContext';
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
      <div
        className="flex h-dvh items-center justify-center"
        style={{ background: '#090c10' }}
      >
        <Spinner className="size-8" />
      </div>
    );
  }

  if (!isAuthenticated) return null;

  return (
    <div className="flex h-dvh flex-col" style={{ background: '#090c10' }}>
      {/* ── Header ──────────────────────────────────────────────── */}
      <header
        className="flex shrink-0 items-center justify-between border-b px-6 py-3"
        style={{
          background: '#0f1318',
          borderColor: 'rgba(255,255,255,0.07)',
        }}
      >
        <div className="flex items-center gap-3">
          <Image
            src="/images/codex-logo.svg"
            alt="CodeX"
            width={32}
            height={32}
            className="size-8"
          />
          <span
            className="text-lg font-bold text-[#e6edf3]"
            style={{ fontFamily: 'var(--font-syne)' }}
          >
            CodeX
          </span>
        </div>

        <div className="flex items-center gap-4">
          <div className="text-right">
            <p
              className="text-sm font-medium text-[#e6edf3]"
              style={{ fontFamily: 'var(--font-dm-sans)' }}
            >
              {user?.username}
            </p>
            <p
              className="text-xs text-[#7d8590]"
              style={{ fontFamily: 'var(--font-dm-mono)' }}
            >
              {user?.email}
            </p>
          </div>
          <button
            type="button"
            onClick={logout}
            className="rounded-lg px-3 py-1.5 text-sm font-medium text-[#7d8590] transition-colors hover:text-[#e6edf3]"
            style={{
              background: '#161b22',
              border: '1px solid rgba(255,255,255,0.07)',
              fontFamily: 'var(--font-dm-sans)',
            }}
          >
            Sign out
          </button>
        </div>
      </header>

      {/* ── Main content ────────────────────────────────────────── */}
      <main className="flex-1 overflow-y-auto">{children}</main>
    </div>
  );
}
