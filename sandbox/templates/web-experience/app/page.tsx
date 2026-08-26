import type { LucideIcon } from 'lucide-react';
import { BarChart3, Camera, FileUp, RefreshCw, Route, Smartphone } from 'lucide-react';

import { AnimatedCounter } from '@/components/motion/AnimatedCounter';
import { KineticHeading } from '@/components/motion/KineticHeading';
import { Marquee } from '@/components/motion/Marquee';
import { Reveal, RevealGroup } from '@/components/motion/Reveal';
import { ScrollProgress } from '@/components/motion/ScrollProgress';
import { JsonLd } from '@/components/seo/JsonLd';
import { Product3D, type ProductHighlight } from '@/components/three/Product3D';
import { Scene3DStory, type StoryStep } from '@/components/three/Scene3DStory';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ART_DIRECTIONS } from '@/lib/motion/presets';
import { buildMeta, organizationJsonLd } from '@/lib/seo';
import { cn } from '@/lib/utils';

// Per-page SEO. The site title, template and OG defaults live in app/metadata.ts —
// rename SITE_NAME there and this page inherits it as `… | SITE_NAME`.
export const metadata = buildMeta({
  title: 'Route planning for small delivery fleets',
  description:
    'Kestrel turns a day of orders into driver-ready routes and re-sequences them when something changes.',
  path: '/',
});

// ONE art direction for the whole page. Everything below reads its type scale,
// spacing rhythm and motion tokens from here, which is what keeps a generated page
// looking art-directed instead of assembled. Swap `product` for `editorial`,
// `kinetic`, `immersive-dark` or `minimal` and the whole page re-skins coherently.
//
// `typeScale` roles are VISUAL sizes, not tag names: `display` for the page's one
// <h1>, `h1` for section <h2>s, `h2` for card headings, `body` for prose.
const ART = ART_DIRECTIONS.product;

interface Feature {
  icon: LucideIcon;
  title: string;
  body: string;
}

const FEATURES: readonly Feature[] = [
  {
    icon: FileUp,
    title: 'Order import',
    body: 'Drop in a CSV or connect the system you already take orders in. Addresses, time windows and package sizes are read on the way in.',
  },
  {
    icon: Route,
    title: 'Route builder',
    body: 'Set the depot, vehicle capacity and shift length. Kestrel sequences the stops, and you drag any of them to override it.',
  },
  {
    icon: RefreshCw,
    title: 'Live changes',
    body: 'A cancelled order or a late start re-sequences the remaining stops and pushes the new list to the driver.',
  },
  {
    icon: Smartphone,
    title: 'Driver app',
    body: 'A stop list, directions and one-tap arrival. It keeps working when the signal drops and syncs once it returns.',
  },
  {
    icon: Camera,
    title: 'Proof of delivery',
    body: 'Signature, photo and a short note captured at the door, attached to the order and searchable afterwards.',
  },
  {
    icon: BarChart3,
    title: 'Reporting',
    body: 'Planned against actual time, per stop, per driver and per week. Every view exports as CSV.',
  },
];

// The spec callouts under the <Product3D> stage. A number and its unit, kept
// short: they are set large, and a number is the thing a reader actually reads.
const DEVICE_SPECS: ProductHighlight[] = [
  { label: 'Stops per run', value: '140' },
  { label: 'Offline cache', value: '12 h' },
  { label: 'Route update', value: '4 s' },
  { label: 'Proof capture', value: '2 taps' },
];

interface Stat {
  value: number;
  suffix?: string;
  label: string;
}

const STATS: readonly Stat[] = [
  { value: 1240, label: 'Fleets planning routes in Kestrel' },
  { value: 18, suffix: ' min', label: 'Median time to plan a full day' },
  { value: 99.9, suffix: '%', label: 'Uptime over the last twelve months' },
  { value: 42, label: 'Countries with active routes' },
];

// The chapters of the scroll-driven 3D story below. Keep each description to a
// sentence or two: one chapter is on screen at a time, beside the scene.
const STORY_STEPS: StoryStep[] = [
  {
    title: 'Import the day of orders',
    description:
      'Upload a CSV or sync the system you already take orders in. Every address is checked on the way in, and the ones Kestrel cannot place are flagged before you plan against them.',
  },
  {
    title: 'Build the routes',
    description:
      'Set the depot, the vans and the shift window. Stops are sequenced in a few seconds, and any of them can be dragged into a different run.',
  },
  {
    title: 'Send them to the drivers',
    description:
      'Drivers get the stop list, the directions and one-tap arrival on their phone. It keeps working through a dead signal and syncs when the signal comes back.',
  },
  {
    title: 'Re-sequence as the day moves',
    description:
      'A cancellation or a late start re-plans what is left of the run, and the new order of stops reaches the driver in a few seconds.',
  },
];

const CUSTOMERS: readonly string[] = [
  'Harbourline Foods',
  'Meadow & Sons',
  'Cedar Provisions',
  'Northgate Bakery',
  'Rivet Supply',
  'Kingsley Florists',
  'Salt Road Coffee',
  'Ferngate Pharmacy',
];

interface Quote {
  quote: string;
  name: string;
  role: string;
}

const QUOTES: readonly Quote[] = [
  {
    quote:
      'We planned routes in a spreadsheet until last spring. It now takes about ten minutes and the drivers stopped calling the office to ask what came next.',
    name: 'Priya Raman',
    role: 'Operations, Harbourline Foods',
  },
  {
    quote:
      'Re-sequencing halfway through the morning is the part that mattered for us. A batch of cancellations used to cost an hour of replanning.',
    name: 'Tom Whitfield',
    role: 'Fleet manager, Cedar Provisions',
  },
  {
    quote:
      'Photos at the door ended most of our missing-parcel disputes. We look one order up and send the picture back the same day.',
    name: 'Ana Duarte',
    role: 'Owner, Rivet Supply',
  },
  {
    quote:
      'Setup took an afternoon, including importing two years of addresses. Nobody needed training beyond the first route.',
    name: 'Marcus Bell',
    role: 'Logistics lead, Northgate Bakery',
  },
];

const NAV_LINKS: readonly { href: string; label: string }[] = [
  { href: '#driver-app', label: 'Driver app' },
  { href: '#features', label: 'Features' },
  { href: '#how-it-works', label: 'How it works' },
  { href: '#customers', label: 'Customers' },
];

// Every CTA below is an <a> styled with `buttonVariants`, never a bare <button>:
// this file is a Server Component (it exports `metadata`), so `onClick` is illegal
// here and adding 'use client' would break that export. Each href points at an id
// that exists on this page — a CTA that goes nowhere is dead UI.
export default function Home() {
  return (
    <>
      {/* ── SCROLL PROGRESS — one per page, sits above everything ───────────── */}
      <ScrollProgress />

      {/* ── HEADER ──────────────────────────────────────────────────────────── */}
      <header className="sticky top-0 z-40 border-b border-border bg-background/80 backdrop-blur">
        <div className={cn(ART.rhythm.container, 'flex h-16 items-center justify-between gap-6')}>
          <a href="/" className="text-sm font-semibold tracking-tight">
            Kestrel
          </a>
          <nav aria-label="Primary" className="hidden items-center gap-6 sm:flex">
            {NAV_LINKS.map((link) => (
              <a
                key={link.href}
                href={link.href}
                className="text-sm text-muted-foreground transition-colors hover:text-foreground"
              >
                {link.label}
              </a>
            ))}
          </nav>
          <a href="#start" className={cn(buttonVariants({ size: 'sm' }))}>
            Start a trial
          </a>
        </div>
      </header>

      <main>
        {/* ── HERO — type-led, on purpose ─────────────────────────────────────
            A page gets ONE standing scene: <Hero3D> or <Product3D>, never both.
            Kestrel sells something we can show, so the budget is spent on the
            <Product3D> stage right below — the object gets the frame instead of
            sitting behind the words as wallpaper. Flip it for a site with nothing
            to put on a pedestal (a bakery, a law firm): wrap this same copy in
            <Hero3D scene="ShaderGradient" eager className="h-[88vh] min-h-[560px]">
            and add a scrim (bg-gradient-to-r from-background via-background/85
            to-transparent) so it stays readable over the scene. */}
        <section
          className={cn(
            ART.rhythm.section,
            'border-b border-border bg-gradient-to-b from-muted/50 to-background',
          )}
        >
          <div className={ART.rhythm.container}>
            <div className="max-w-2xl">
              <Reveal
                as="p"
                direction="none"
                transition={ART.motion.defaultTransition}
                className="text-sm font-medium uppercase tracking-[0.18em] text-muted-foreground"
              >
                Kestrel
              </Reveal>

              <KineticHeading
                as="h1"
                by="word"
                transition={ART.motion.defaultTransition}
                stagger={ART.motion.defaultStagger}
                className={cn(ART.typeScale.display, 'mt-6')}
              >
                Route planning for small delivery fleets
              </KineticHeading>

              <RevealGroup
                className={cn('mt-8 flex flex-col items-start', ART.rhythm.gap)}
                transition={ART.motion.defaultTransition}
                stagger={ART.motion.defaultStagger}
                delay={0.15}
              >
                <p className={cn(ART.typeScale.body, 'max-w-xl sm:text-lg')}>
                  Give Kestrel the day of orders and it returns a driver-ready run for every van,
                  then keeps it correct as cancellations and late starts come in.
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <a href="#start" className={cn(buttonVariants({ size: 'lg' }))}>
                    Start a trial
                  </a>
                  <a
                    href="#how-it-works"
                    className={cn(buttonVariants({ variant: 'outline', size: 'lg' }))}
                  >
                    See a sample route
                  </a>
                </div>
                <p className="text-sm text-muted-foreground">
                  Fourteen days, no card. Import a CSV to plan against your own stops.
                </p>
              </RevealGroup>
            </div>
          </div>
        </section>

        {/* ── PRODUCT — the object as the SUBJECT ──────────────────────────────
            The scene is chosen from what Kestrel SELLS, not from a mood: the
            thing a customer holds is the driver app, so the stage carries
            `DeviceShowcase` — a real device with live UI on the screen — not an
            abstract blob that would fit any company on earth.
            pickSubjectScene() encodes that choice; the row for an app is
            `DeviceShowcase`, and the row for routes and fleets is `GlobeNetwork`,
            which is what the scroll story below runs.
            <Product3D> renders its own <section> with the copy AROUND the object,
            so there is no wrapper height and no scrim over it. It takes no `id`
            prop — the div carries the nav anchor. */}
        <div id="driver-app">
          <Product3D
            scene="DeviceShowcase"
            eyebrow="The driver app"
            title="What the driver actually carries"
            description="Every planned route ends up here: the stop list, the directions and the proof of delivery, on the phone already in the van. It keeps working through a dead signal and syncs the moment one comes back."
            highlights={DEVICE_SPECS}
            ariaLabel="The Kestrel driver app on a phone, showing the next stop on a route"
            posterVariant="brand"
          />
        </div>

        {/* ── CUSTOMER STRIP ─────────────────────────────────────────────────── */}
        <section aria-label="Companies delivering with Kestrel" className="border-y border-border bg-muted/40 py-8">
          <Marquee speed={44} gap="3.5rem">
            {CUSTOMERS.map((name) => (
              <span
                key={name}
                className="whitespace-nowrap text-sm font-medium tracking-wide text-muted-foreground"
              >
                {name}
              </span>
            ))}
          </Marquee>
        </section>

        {/* ── FEATURES ───────────────────────────────────────────────────────── */}
        <section id="features" className={ART.rhythm.section}>
          <div className={ART.rhythm.container}>
            <RevealGroup
              className="max-w-2xl"
              transition={ART.motion.defaultTransition}
              stagger={ART.motion.defaultStagger}
            >
              <p className="text-sm font-medium uppercase tracking-[0.18em] text-muted-foreground">
                What is included
              </p>
              <h2 className={cn(ART.typeScale.h1, 'mt-4')}>
                Everything a dispatcher touches in a day
              </h2>
              <p className={cn(ART.typeScale.body, 'mt-4')}>
                One plan, one driver app and one record of what happened at each door. There is no
                separate tracking tool to keep in step.
              </p>
            </RevealGroup>

            <RevealGroup
              className={cn('mt-14 grid sm:grid-cols-2 lg:grid-cols-3', ART.rhythm.gap)}
              itemClassName="h-full"
              transition={ART.motion.defaultTransition}
              stagger={ART.motion.defaultStagger}
            >
              {FEATURES.map((feature) => {
                const Icon = feature.icon;
                return (
                  <Card key={feature.title} className="h-full">
                    <CardHeader>
                      <Icon aria-hidden="true" className="h-5 w-5 text-muted-foreground" />
                      <CardTitle className="pt-2 text-lg">{feature.title}</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <CardDescription className="leading-relaxed">{feature.body}</CardDescription>
                    </CardContent>
                  </Card>
                );
              })}
            </RevealGroup>
          </div>
        </section>

        {/* ── STATS ──────────────────────────────────────────────────────────── */}
        <section className={cn(ART.rhythm.section, 'border-y border-border bg-muted/40')}>
          <div className={ART.rhythm.container}>
            <h2 className="sr-only">Kestrel in numbers</h2>
            <RevealGroup
              as="ul"
              itemAs="li"
              className="grid grid-cols-2 gap-10 lg:grid-cols-4"
              transition={ART.motion.defaultTransition}
              stagger={ART.motion.defaultStagger}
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

        {/* ── HOW IT WORKS — scroll-driven 3D story ───────────────────────────── */}
        {/* The page's SECOND scene, and its last: one standing scene (the
            <Product3D> stage above) plus one <Scene3DStory> is the entire 3D
            budget for a page. `GlobeNetwork` because the story IS the network —
            route arcs flying between cities, brightening as the chapters advance.
            A route-planning product showing an abstract shape here would be the
            generic choice; the globe is the one only this company could wear. It
            is deliberately a DIFFERENT scene from the stage above, so it reads as
            a new chapter rather than a repeat.
            The section pins the canvas and scrubs it with the scroll — scroll down
            and the camera flies forward, scroll back and it rewinds. Nothing to
            wire: pick the scene and write the chapters. Height ≈ (steps + 1) ×
            100vh, and no ancestor may have `overflow-hidden` or the pinning
            silently stops working. */}
        <div id="how-it-works">
          <Scene3DStory
            scene="GlobeNetwork"
            eyebrow="How it works"
            title="Three steps in the morning, and one that runs all day"
            height="500vh"
            steps={STORY_STEPS}
            posterVariant="brand"
          />
        </div>

        {/* ── TESTIMONIALS ───────────────────────────────────────────────────── */}
        <section id="customers" className={cn(ART.rhythm.section, 'border-t border-border')}>
          <div className={cn(ART.rhythm.container, 'mb-12')}>
            <RevealGroup
              className="max-w-2xl"
              transition={ART.motion.defaultTransition}
              stagger={ART.motion.defaultStagger}
            >
              <p className="text-sm font-medium uppercase tracking-[0.18em] text-muted-foreground">
                Customers
              </p>
              <h2 className={cn(ART.typeScale.h1, 'mt-4')}>What dispatchers tell us</h2>
            </RevealGroup>
          </div>

          <Marquee speed={60} gap="1.5rem">
            {QUOTES.map((entry) => (
              <figure
                key={entry.name}
                className="w-[19rem] shrink-0 rounded-lg border border-border bg-card p-6 sm:w-[24rem]"
              >
                <blockquote className="text-sm leading-relaxed text-card-foreground">
                  {entry.quote}
                </blockquote>
                <figcaption className="mt-4 text-xs text-muted-foreground">
                  {entry.name}, {entry.role}
                </figcaption>
              </figure>
            ))}
          </Marquee>
        </section>

        {/* ── CTA ────────────────────────────────────────────────────────────── */}
        <section id="start" className={cn(ART.rhythm.section, 'border-t border-border')}>
          <div
            className={cn(
              ART.rhythm.container,
              'flex flex-col items-start gap-10 md:flex-row md:items-end md:justify-between',
            )}
          >
            <div className="max-w-xl">
              <KineticHeading
                as="h2"
                by="word"
                transition={ART.motion.defaultTransition}
                stagger={ART.motion.defaultStagger}
                className={ART.typeScale.h1}
              >
                Try it on one week of orders
              </KineticHeading>
              <Reveal delay={0.1} transition={ART.motion.defaultTransition}>
                <p className={cn(ART.typeScale.body, 'mt-4')}>
                  Send us a week of past orders and we will plan them beside your own routes, so you
                  can compare the two before anything changes for your drivers.
                </p>
              </Reveal>
            </div>

            <Reveal
              direction="up"
              distance="sm"
              delay={0.15}
              transition={ART.motion.defaultTransition}
              className="flex flex-wrap items-center gap-3"
            >
              <a href="#start" className={cn(buttonVariants({ size: 'lg' }), 'text-base')}>
                Start a trial
              </a>
              <a
                href="#how-it-works"
                className={cn(buttonVariants({ variant: 'outline', size: 'lg' }))}
              >
                Book a walkthrough
              </a>
            </Reveal>
          </div>
        </section>
      </main>

      {/* ── FOOTER ──────────────────────────────────────────────────────────── */}
      <footer className="border-t border-border">
        <div
          className={cn(
            ART.rhythm.container,
            'flex flex-col gap-8 py-12 sm:flex-row sm:items-center sm:justify-between',
          )}
        >
          <div>
            <p className="text-sm font-semibold tracking-tight">Kestrel</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Route planning for small delivery fleets.
            </p>
          </div>
          <nav
            aria-label="Footer"
            className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-muted-foreground"
          >
            {NAV_LINKS.map((link) => (
              <a key={link.href} href={link.href} className="transition-colors hover:text-foreground">
                {link.label}
              </a>
            ))}
            <a href="#start" className="transition-colors hover:text-foreground">
              Start a trial
            </a>
          </nav>
        </div>
      </footer>

      <JsonLd data={organizationJsonLd({ name: 'Kestrel' })} />
    </>
  );
}
