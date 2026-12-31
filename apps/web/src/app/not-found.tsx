/**
 * 404 page component displayed when a route is not found.
 * Features:
 * - Error message display
 * - Return to home button
 * - Responsive layout
 */

'use client';

import Link from 'next/link';

import { VesselWordmark } from '@/components/brand/wordmark';
import { buttonVariants } from '@/components/ui/button';

export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col overflow-y-auto bg-vessel-bg px-6 py-6 text-vessel-text sm:px-12 sm:py-8">
      <Link href="/" aria-label="Vessel, home" className="self-start rounded-lg">
        <VesselWordmark />
      </Link>

      <div className="my-auto w-full max-w-3xl py-12">
        <h1 className="display text-6xl sm:text-8xl">Page not found</h1>
        <p className="mt-7 max-w-xl text-lg leading-relaxed text-vessel-dim">
          There is nothing at this address, so check it for a typo or return to the
          home page.
        </p>

        <div className="mt-9">
          <Link href="/" className={buttonVariants({ size: 'lg' })}>
            Return home
          </Link>
        </div>
      </div>
    </div>
  );
}
