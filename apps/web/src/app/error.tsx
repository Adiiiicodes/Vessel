/**
 * Error boundary component for handling runtime errors.
 * Features:
 * - Error reporting
 * - Recovery options
 * - Development error details
 *
 * It takes the whole page, in the same frame as the sign-in pages: the
 * wordmark, a headline, the one sentence the error gave us, and what can be
 * done about it. No box around it, because there is nothing else on the page
 * for a box to set it apart from.
 */

'use client';

import type { Route } from 'next';
import Link from 'next/link';

import { CONTACT_URL, IS_DEV_ENV } from '@/lib/constants';
import { VesselWordmark } from '@/components/brand/wordmark';
import { Button, buttonVariants } from '@/components/ui/button';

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

  return (
    <div className="flex min-h-dvh flex-col overflow-y-auto bg-vessel-bg px-6 py-6 text-vessel-text sm:px-12 sm:py-8">
      <Link href="/" aria-label="Vessel, home" className="self-start rounded-lg">
        <VesselWordmark />
      </Link>

      <div className="my-auto w-full max-w-3xl py-12">
        <h1 className="display text-6xl sm:text-8xl">Something went wrong</h1>
        <p className="mt-7 max-w-xl break-words text-lg leading-relaxed text-vessel-dim">
          {error.message || 'An unexpected error stopped this page from loading.'}
        </p>
        {error.digest && (
          <p className="mt-3 text-sm text-vessel-muted">
            Error ID <span className="font-mono text-vessel-dim">{error.digest}</span>
          </p>
        )}

        <div className="mt-9 flex flex-wrap gap-3">
          <Button size="lg" onClick={() => reset()}>
            Try again
          </Button>
          <Link href="/" className={buttonVariants({ size: 'lg', variant: 'outline' })}>
            Return home
          </Link>
          <Link
            href={generateErrorReport() as Route}
            target="_blank"
            className={buttonVariants({ size: 'lg', variant: 'ghost' })}
          >
            Report issue
          </Link>
        </div>
      </div>
    </div>
  );
}
