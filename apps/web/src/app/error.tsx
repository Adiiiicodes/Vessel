/**
 * Error boundary component for handling runtime errors.
 * Features:
 * - Error reporting
 * - Recovery options
 * - Development error details
 */

'use client';

import type { Route } from 'next';
import Link from 'next/link';

import { Bug, Home, RefreshCcw } from 'lucide-react';

import { CONTACT_URL, IS_DEV_ENV } from '@/lib/constants';

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const generateErrorReport = () => {
    const timestamp = new Date().toISOString();
    let errorMessage = `Error Details:
Time: ${timestamp}
Digest: ${error.digest || 'No digest available'}
URL: ${window.location.href}`;

    if (IS_DEV_ENV) {
      errorMessage += `
Message: ${error.message || 'Unknown error'}
Stack: ${error.stack || 'No stack trace available'}`;
    }

    return `${CONTACT_URL}?type=other&message=${encodeURIComponent(errorMessage)}`;
  };

  const outlineBtn = {
    background: 'transparent',
    border: '1px solid rgba(255,255,255,0.07)',
    color: 'var(--vessel-text)',
    fontFamily: 'var(--font-syne)',
  };

  return (
    <div
      className="flex min-h-screen flex-col items-center justify-center p-4"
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
      <div
        className="relative w-full max-w-lg rounded-2xl p-8"
        style={{
          background: 'var(--vessel-raised)',
          border: '1px solid rgba(239,68,68,0.2)',
          boxShadow: '0 0 60px rgba(0,0,0,0.5)',
        }}
      >
        <p
          className="mb-2 text-sm tracking-widest uppercase text-red-400"
          style={{ fontFamily: 'var(--font-dm-mono)' }}
        >
          Runtime Error
        </p>
        <h1
          className="mb-3 text-3xl font-bold text-vessel-text"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          Something went wrong!
        </h1>
        <div
          className="mb-6 text-sm text-vessel-muted"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          <p>
            {error.message ||
              'An unexpected error occurred. Please try again later.'}
          </p>
          {error.digest && (
            <p
              className="mt-2 text-xs"
              style={{ fontFamily: 'var(--font-dm-mono)' }}
            >
              Error ID:{' '}
              <span className="text-vessel-accent">{error.digest}</span>
            </p>
          )}
        </div>
        <div className="flex flex-col justify-end gap-3 sm:flex-row">
          <button
            onClick={() => reset()}
            className="inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5
              text-sm font-semibold transition-all hover:-translate-y-0.5 hover:brightness-110"
            style={outlineBtn}
          >
            <RefreshCcw className="size-4" />
            Try Again
          </button>
          <Link
            href={generateErrorReport() as Route}
            target="_blank"
            className="inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5
              text-sm font-semibold transition-all hover:-translate-y-0.5 hover:brightness-110"
            style={outlineBtn}
          >
            <Bug className="size-4" />
            Report Issue
          </Link>
          <Link
            href="/"
            className="inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5
              text-sm font-bold transition-all hover:brightness-110 hover:-translate-y-0.5"
            style={{
              background: 'var(--vessel-accent)',
              color: 'var(--vessel-bg)',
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
