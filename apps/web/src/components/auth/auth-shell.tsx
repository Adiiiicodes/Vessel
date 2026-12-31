/**
 * The frame both account pages sit in: the form on the hull-dark side, and a
 * bottle-green field beside it that says, in one sentence, what is on the other
 * side of the form.
 *
 * NO CARD. The form is the page; putting a box around it would only say that
 * the page had nothing else on it. Below `lg` the field is dropped rather than
 * stacked, because a phone has room for the form and not for a poster.
 *
 * A server component: nothing here needs a browser.
 */

import type { ReactNode } from 'react';
import Link from 'next/link';

import { VesselWordmark } from '@/components/brand/wordmark';

export function AuthShell({
  title,
  aside,
  statement,
  detail,
  children,
}: {
  /** The page's heading. */
  title: string;
  /** The line under it: the way to the other account page. */
  aside: ReactNode;
  /** The field's headline. Something the repository can back. */
  statement: string;
  /** One sentence under the headline. */
  detail: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-h-dvh overflow-y-auto bg-vessel-bg text-vessel-text lg:grid-cols-[minmax(0,34rem)_1fr]">
      <div className="flex min-h-dvh flex-col px-6 py-6 sm:px-12 sm:py-8">
        <Link href="/" aria-label="Vessel, home" className="self-start rounded-lg">
          <VesselWordmark />
        </Link>

        <div className="my-auto w-full max-w-sm py-12">
          <h1 className="display text-5xl leading-[0.95]">{title}</h1>
          <p className="mt-4 text-sm text-vessel-muted">{aside}</p>
          <div className="mt-9">{children}</div>
        </div>
      </div>

      <aside className="hidden flex-col justify-end bg-vessel-field p-12 text-vessel-on-field lg:flex xl:p-16">
        <p className="display max-w-[11ch] text-[clamp(4rem,7.4vw,8.5rem)] leading-[0.86]">
          {statement}
        </p>
        <p className="mt-8 max-w-md text-lg leading-relaxed text-vessel-on-field/80">{detail}</p>
      </aside>
    </div>
  );
}
