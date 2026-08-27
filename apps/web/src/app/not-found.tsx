/**
 * 404 page component displayed when a route is not found.
 * Features:
 * - Error message display
 * - Return to home button
 * - Responsive layout
 */

'use client';

import Link from 'next/link';

import { Home } from 'lucide-react';

export default function NotFound() {
  return (
    <div
      className="flex min-h-screen flex-col items-center justify-center p-4"
      style={{ background: '#090c10' }}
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
      <div
        className="relative w-full max-w-lg rounded-2xl p-8"
        style={{
          background: '#0f1318',
          border: '1px solid rgba(255,255,255,0.07)',
          boxShadow: '0 0 60px rgba(0,0,0,0.5)',
        }}
      >
        <p
          className="mb-2 text-sm tracking-widest uppercase text-[#00e5ff]"
          style={{ fontFamily: 'var(--font-dm-mono)' }}
        >
          Error 404
        </p>
        <h1
          className="mb-3 text-3xl font-bold text-[#e6edf3]"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          Page Not Found
        </h1>
        <p
          className="mb-6 text-sm text-[#7d8590]"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          Sorry, we couldn&apos;t find the page you&apos;re looking for. Please
          check the URL or navigate back to the homepage.
        </p>
        <div className="flex justify-end">
          <Link
            href="/"
            className="inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-bold
              transition-all hover:brightness-110 hover:-translate-y-0.5"
            style={{
              background: '#00e5ff',
              color: '#090c10',
              fontFamily: 'var(--font-syne)',
              boxShadow: '0 0 20px rgba(0,229,255,0.2)',
            }}
          >
            <Home className="size-4" />
            Return Home
          </Link>
        </div>
      </div>
    </div>
  );
}
