/**
 * Global error boundary component for handling runtime errors.
 * Features:
 * - Error reporting
 * - Recovery options
 *
 * IT REPLACES THE ROOT LAYOUT, so it can count on nothing the layout provides.
 * It renders its own `<html>` and `<body>`, imports the stylesheet itself, and
 * loads the two faces its text is set in with the same declarations as
 * `layout.tsx`. The mono face is left to the system: only the error id uses it.
 */

'use client';

import type { Route } from 'next';
import { Bricolage_Grotesque, Hanken_Grotesk } from 'next/font/google';
import Link from 'next/link';

import { CONTACT_URL } from '@/lib/constants';
import { VesselWordmark } from '@/components/brand/wordmark';
import { Button, buttonVariants } from '@/components/ui/button';

import './globals.css';

const display = Bricolage_Grotesque({
  subsets: ['latin'],
  axes: ['opsz', 'wdth'],
  variable: '--font-display',
  display: 'swap',
});

const sans = Hanken_Grotesk({
  subsets: ['latin'],
  variable: '--font-sans',
  display: 'swap',
});

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {

  const generateErrorReport = () => {
    const timestamp = new Date().toISOString();
    const errorMessage = `Error Details:
Time: ${timestamp}
Digest: ${error.digest || 'No digest available'}
URL: ${window.location.href}`;

    return `${CONTACT_URL}?type=other&message=${encodeURIComponent(errorMessage)}`;
  };

  return (
    <html lang="en" className={`${display.variable} ${sans.variable}`}>
      <body className="h-dvh text-pretty antialiased">
        <div className="flex min-h-dvh flex-col overflow-y-auto bg-vessel-bg px-6 py-6 text-vessel-text sm:px-12 sm:py-8">
          <VesselWordmark className="self-start" />

          <div role="alert" className="my-auto w-full max-w-3xl py-12">
            <h1 className="display text-6xl sm:text-8xl">Critical Error</h1>
            <p className="mt-7 max-w-xl text-lg leading-relaxed text-vessel-dim">
              Vessel hit an error it could not recover from, so the application has
              to be reloaded.
            </p>
            {error.digest && (
              <p className="mt-3 text-sm text-vessel-muted">
                Error ID <span className="font-mono text-vessel-dim">{error.digest}</span>
              </p>
            )}

            <div className="mt-9 flex flex-wrap gap-3">
              <Button size="lg" onClick={() => reset()}>
                Reload application
              </Button>
              <Link
                href={generateErrorReport() as Route}
                target="_blank"
                className={buttonVariants({ size: 'lg', variant: 'outline' })}
              >
                Report issue
              </Link>
            </div>
          </div>
        </div>
      </body>
    </html>
  );
}
