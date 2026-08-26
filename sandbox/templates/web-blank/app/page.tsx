import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { buildMeta } from '@/lib/seo';
import { cn } from '@/lib/utils';

// The motion layer. These are the ONLY animation primitives this app uses —
// compose them, never hand-write motion/gsap code. They are client components,
// so a Server Component page like this one can render them freely.
import { AnimatedCounter } from '@/components/motion/AnimatedCounter';
import { KineticHeading } from '@/components/motion/KineticHeading';
import { Marquee } from '@/components/motion/Marquee';
import { Reveal, RevealGroup } from '@/components/motion/Reveal';
import { ScrollProgress } from '@/components/motion/ScrollProgress';

// This file exports `metadata`, so it MUST stay a Server Component: never add
// 'use client' here and never put an onClick on this page. Every call to action
// is a real <a> pointing at a real id further down the page.
export const metadata = buildMeta({
  description:
    'Fieldnote turns a building survey walk-through into a finished inspection report before the surveyor leaves the site.',
  path: '/',
});

const FEATURES = [
  {
    title: 'Capture works offline',
    body: 'Surveys happen in basements, plant rooms and half-built floors. Notes, photos and measurements are written to the device first and sync when the phone finds a signal again.',
  },
  {
    title: 'Defect codes are built in',
    body: 'RICS condition ratings and your practice’s own defect list are preloaded. Pick a code and the standard wording drops in, ready to be edited.',
  },
  {
    title: 'Photos keep their context',
    body: 'Each photo carries the room, elevation and time it was taken, so nothing has to be renamed or re-sorted back at the desk.',
  },
  {
    title: 'Output your clients accept',
    body: 'Export into the Word template the practice already uses, or send a read-only link that expires after ninety days.',
  },
];

const STATS = [
  { value: 18400, suffix: '', label: 'Reports filed through Fieldnote last year' },
  { value: 26, suffix: ' min', label: 'Median desk time per report, down from 95' },
  { value: 312, suffix: '', label: 'Surveying practices using it daily' },
  { value: 99.7, suffix: '%', label: 'Surveys that synced on the first attempt' },
];

const PRACTICES = [
  'Harlow & Bright',
  'Pennard Surveying',
  'North Quay Building Consultancy',
  'Marsh + Coyle',
  'Dunbar Property Services',
  'Kell Structural',
];

export default function Home() {
  return (
    <>
      {/* Reading-progress bar. Mount once, at the top of the page. */}
      <ScrollProgress />

      <main id="top" className="bg-background text-foreground">
        {/* ---------------------------------------------------------------- */}
        {/* Hero — one KineticHeading per page, then a RevealGroup for the    */}
        {/* rest of the stack so the copy and CTAs arrive in sequence.        */}
        {/* ---------------------------------------------------------------- */}
        <section className="mx-auto w-full max-w-5xl px-6 pb-20 pt-24 sm:pb-28 sm:pt-32">
          <KineticHeading
            as="h1"
            by="word"
            className="max-w-3xl text-balance text-4xl font-semibold leading-[1.08] tracking-tight sm:text-5xl lg:text-6xl"
          >
            Inspection reports that are finished before you leave the site
          </KineticHeading>

          <RevealGroup className="mt-8 flex max-w-2xl flex-col items-start gap-6" stagger="normal">
            <p className="text-lg leading-relaxed text-muted-foreground">
              Surveyors record findings on a phone while they walk the building. Fieldnote assembles the
              photos, measurements and defect codes into the report format your client already expects.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <a href="#features" className={cn(buttonVariants({ size: 'lg' }))}>
                See how a report is built
              </a>
              <a href="#numbers" className={cn(buttonVariants({ variant: 'outline', size: 'lg' }))}>
                Read the numbers
              </a>
            </div>
            <p className="text-sm text-muted-foreground">
              Works on iPhone and Android. No survey data leaves the device until you sync it.
            </p>
          </RevealGroup>
        </section>

        {/* ---------------------------------------------------------------- */}
        {/* Features — one RevealGroup over the grid. The group choreographs  */}
        {/* the cards; do NOT wrap each card in its own <Reveal>.             */}
        {/* ---------------------------------------------------------------- */}
        <section id="features" className="border-t border-border">
          <div className="mx-auto w-full max-w-5xl px-6 py-20 sm:py-24">
            <Reveal>
              <h2 className="max-w-2xl text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
                Four things that decide whether a survey tool survives contact with a building
              </h2>
            </Reveal>

            <RevealGroup
              className="mt-12 grid gap-6 sm:grid-cols-2"
              itemClassName="h-full"
              stagger="tight"
            >
              {/* The hover lift is plain CSS — row 1 of the motion decision tree,
                  and the cheapest quality there is. Every interactive element
                  needs a visible response; a card with no hover is a dead card.
                  `--ease-gentle` is declared in app/globals.css and is the same
                  curve the Reveal above it uses. */}
              {FEATURES.map((feature) => (
                <Card
                  key={feature.title}
                  className="h-full bg-card transition-transform duration-200 ease-[var(--ease-gentle)] hover:-translate-y-1"
                >
                  <CardHeader>
                    <CardTitle className="text-lg">{feature.title}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm leading-relaxed text-muted-foreground">{feature.body}</p>
                  </CardContent>
                </Card>
              ))}
            </RevealGroup>
          </div>
        </section>

        {/* ---------------------------------------------------------------- */}
        {/* Stats — AnimatedCounter renders the final number on the server,   */}
        {/* then counts up to it when the band scrolls into view.             */}
        {/* ---------------------------------------------------------------- */}
        <section id="numbers" className="border-t border-border bg-muted/40">
          <div className="mx-auto w-full max-w-5xl px-6 py-20 sm:py-24">
            <Reveal>
              <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">
                Twelve months to March
              </p>
            </Reveal>

            <RevealGroup
              as="ul"
              itemAs="li"
              className="mt-10 grid gap-10 sm:grid-cols-2 lg:grid-cols-4"
              pattern="cascade"
              stagger="tight"
            >
              {STATS.map((stat) => (
                <div key={stat.label}>
                  <p className="text-4xl font-semibold tracking-tight sm:text-5xl">
                    <AnimatedCounter value={stat.value} suffix={stat.suffix} />
                  </p>
                  <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{stat.label}</p>
                </div>
              ))}
            </RevealGroup>
          </div>
        </section>

        {/* ---------------------------------------------------------------- */}
        {/* Marquee — a slow, seamless ticker. Pure CSS, pauses on hover,     */}
        {/* falls back to a wrapped static row under reduced motion.          */}
        {/* ---------------------------------------------------------------- */}
        <section aria-labelledby="practices-heading" className="border-t border-border py-16">
          <h2 id="practices-heading" className="sr-only">
            Practices using Fieldnote
          </h2>
          <Reveal direction="none">
            <p className="mx-auto mb-8 w-full max-w-5xl px-6 text-sm text-muted-foreground">
              In daily use at
            </p>
          </Reveal>
          <Marquee speed={40} gap="3.5rem">
            {PRACTICES.map((practice) => (
              <span
                key={practice}
                className="whitespace-nowrap text-lg font-medium tracking-tight text-muted-foreground"
              >
                {practice}
              </span>
            ))}
          </Marquee>
        </section>

        {/* ---------------------------------------------------------------- */}
        {/* Closing CTA — a real anchor styled with buttonVariants. A page    */}
        {/* that exports metadata cannot own an onClick; if you genuinely     */}
        {/* need one, use <MagneticButton> inside a 'use client' component.   */}
        {/* ---------------------------------------------------------------- */}
        <section id="start" className="border-t border-border">
          <div className="mx-auto w-full max-w-3xl px-6 py-24 text-center sm:py-32">
            <RevealGroup className="flex flex-col items-center gap-6" distance="lg">
              <h2 className="text-balance text-3xl font-semibold tracking-tight sm:text-4xl">
                Try it on your next condition survey
              </h2>
              <p className="max-w-xl text-base leading-relaxed text-muted-foreground">
                We set up your defect list and report template first, so the trial runs on your own
                paperwork rather than a demo account. Setup takes about a day.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <a href="#enquiries" className={cn(buttonVariants({ size: 'lg' }))}>
                  Arrange a setup call
                </a>
                <a href="#features" className={cn(buttonVariants({ variant: 'ghost', size: 'lg' }))}>
                  Back to the detail
                </a>
              </div>
            </RevealGroup>
          </div>
        </section>
      </main>

      <footer id="enquiries" className="border-t border-border bg-card">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-12 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <p className="text-sm font-medium">Fieldnote</p>
            <p className="mt-2 max-w-sm text-sm leading-relaxed text-muted-foreground">
              Survey capture and report assembly for building surveyors. Made in Bristol.
            </p>
          </div>
          <address className="text-sm not-italic leading-relaxed text-muted-foreground">
            <p>Weekdays, 9am to 5pm</p>
            <p>hello@fieldnote.example</p>
            <p>+44 117 496 0140</p>
            <p className="mt-4">
              <a href="#top" className="underline underline-offset-4 hover:text-foreground">
                Back to top
              </a>
            </p>
          </address>
        </div>
      </footer>
    </>
  );
}
