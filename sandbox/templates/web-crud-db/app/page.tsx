import { desc, sql } from 'drizzle-orm';

import { getPageContent } from '@/lib/content';
import { getDb } from '@/lib/db';
import { submissions, type Submission } from '@/lib/db/schema';
import { ContactForm } from '@/components/contact-form';
import { AnimatedCounter } from '@/components/motion/AnimatedCounter';
import { Reveal, RevealGroup } from '@/components/motion/Reveal';
import { ScrollProgress } from '@/components/motion/ScrollProgress';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

// This page reads the database AND its own copy, so it must run per REQUEST, never
// at build time. `getPageContent` needs it too: a prerendered page would freeze the
// copy that was baked at build time and published edits would never appear.
// Without this line Next would try to prerender it during `npm run build`, the
// `getDb()` call below would look for a DATABASE_URL that does not exist in the
// offline sandbox, and the build would fail. Every page that queries the DB on
// the server needs this.
export const dynamic = 'force-dynamic';

interface HomeData {
  /** How many rows are in the submissions table right now. */
  total: number;
  /** The five most recent rows, newest first. */
  recent: Submission[];
  /** Set when the database was unreachable — the page still renders. */
  error: string | null;
}

/**
 * Reads the page's data at request time. `getDb()` is called INSIDE this
 * function (never at module top level) and the whole query is wrapped in a
 * try/catch, so a preview with no DATABASE_URL yet degrades to an empty state
 * instead of a 500.
 */
async function loadHomeData(): Promise<HomeData> {
  try {
    const db = getDb();

    const [totals] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(submissions);

    const recent = await db
      .select()
      .from(submissions)
      .orderBy(desc(submissions.createdAt))
      .limit(5);

    return { total: totals?.total ?? 0, recent, error: null };
  } catch (err) {
    return {
      total: 0,
      recent: [],
      error: err instanceof Error ? err.message : 'Could not reach the database.',
    };
  }
}

/** `2026-07-25` — deterministic, so server and client never disagree. */
function formatDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export default async function Home() {
  const { total, recent, error } = await loadHomeData();
  // EVERY user-facing string on this page comes from content/site.json through
  // this reader — never typed inline. `t('hero', 'title')` reads the field
  // `{ id: 'hero' } → { key: 'title' }` of the page whose route is '/'.
  const t = await getPageContent('/');
  const heroImage = t('hero', 'image');

  return (
    <>
      <ScrollProgress />

      <main className="container mx-auto flex min-h-screen flex-col gap-16 py-16">
        {/* RevealGroup choreographs the stack: the heading leads, the rest follows. */}
        <RevealGroup className="flex flex-col items-center gap-4 text-center">
          <p className="text-sm font-medium uppercase tracking-widest text-muted-foreground">
            {t('hero', 'eyebrow')}
          </p>
          <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">{t('hero', 'title')}</h1>
          <p className="max-w-prose text-lg text-muted-foreground">{t('hero', 'body')}</p>
          {/* An image field is a URL. Empty means "no image" — render nothing. */}
          {heroImage ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={heroImage}
              alt={t('hero', 'title')}
              className="mt-4 w-full max-w-3xl rounded-xl border border-border object-cover"
            />
          ) : null}
        </RevealGroup>

        <Reveal as="section" direction="up" distance="lg" aria-labelledby="stats-heading">
          <h2 id="stats-heading" className="sr-only">
            Database summary
          </h2>
          <RevealGroup
            className="mx-auto grid w-full max-w-3xl gap-6 sm:grid-cols-2"
            itemClassName="h-full"
            stagger="tight"
          >
            <Card className="h-full">
              <CardHeader>
                <CardDescription>{t('stats', 'totalLabel')}</CardDescription>
                <CardTitle className="text-4xl">
                  <AnimatedCounter value={total} />
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">{t('stats', 'totalNote')}</p>
              </CardContent>
            </Card>

            <Card className="h-full">
              <CardHeader>
                <CardDescription>{t('stats', 'shownLabel')}</CardDescription>
                <CardTitle className="text-4xl">
                  <AnimatedCounter value={recent.length} />
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">{t('stats', 'shownNote')}</p>
              </CardContent>
            </Card>
          </RevealGroup>
        </Reveal>

        <Reveal as="section" className="mx-auto w-full max-w-3xl" aria-labelledby="recent-heading">
          <h2 id="recent-heading" className="text-2xl font-semibold tracking-tight">
            {t('recent', 'heading')}
          </h2>

          {error ? (
            <p className="mt-4 text-sm text-muted-foreground">
              {t('recent', 'unreachable')} ({error})
            </p>
          ) : recent.length === 0 ? (
            <p className="mt-4 text-sm text-muted-foreground">{t('recent', 'empty')}</p>
          ) : (
            <RevealGroup
              as="ul"
              itemAs="li"
              className="mt-6 flex flex-col gap-4"
              stagger="tight"
              distance="sm"
            >
              {recent.map((row) => (
                <Card key={row.id}>
                  <CardHeader>
                    <CardTitle className="text-base">{row.name}</CardTitle>
                    <CardDescription>
                      {row.email} · {formatDate(row.createdAt)}
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm text-muted-foreground">{row.message}</p>
                  </CardContent>
                </Card>
              ))}
            </RevealGroup>
          )}
        </Reveal>

        <Reveal as="section" className="mx-auto w-full max-w-md" aria-labelledby="contact-heading">
          <Card>
            <CardHeader>
              <CardTitle id="contact-heading">{t('contact', 'title')}</CardTitle>
              <CardDescription>{t('contact', 'description')}</CardDescription>
            </CardHeader>
            <CardContent>
              {/* Interactive, so it lives in its own 'use client' file. This page
                  stays a Server Component and keeps its database access. */}
              <ContactForm />
            </CardContent>
          </Card>
        </Reveal>
      </main>
    </>
  );
}
