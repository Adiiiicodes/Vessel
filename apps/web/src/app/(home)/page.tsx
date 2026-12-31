/**
 * The Vessel landing page.
 *
 * WHAT WAS DELETED, AND WHY IT HAD TO BE. The first version of this page sold a
 * product that does not exist: three priced plans for a platform with no
 * billing surface a user can reach, an uptime promise for a deployment running
 * on one laptop, three testimonials from named people who have never used it,
 * and a FAQ promising SSO/SAML, audit logs and custom images. Each of those is
 * a claim a reader would act on. They are quoted in full in `.agent/logs.md`
 * under T093 so that deleting them is on the record rather than silent.
 *
 * WHAT REPLACED THEM: what is in this repository. Every capability named below
 * has code behind it, and the ones that are partly built say so in the same
 * sentence — the collaboration section says outright that text arrives on save,
 * because that is what the hub does today (the M3 review, and the expected
 * failure in `e2e/collab.spec.ts`). `e2e/brand.spec.ts` keeps it that way.
 *
 * HOW IT IS LAID OUT. Three flat fields, one per idea: the hull-dark page for
 * what the product is, a bottle-green band for the people in it, and one orange
 * band at the end for the only thing the page asks you to do. Lists are ruled
 * rows rather than cards, because six things that are all true do not each need
 * a box around them.
 *
 * A SERVER COMPONENT. The one interactive flourish — the call to action leans
 * toward the pointer — is its own client leaf (`Magnetic`), so nothing else
 * here ships to a browser.
 */

import Link from 'next/link';

import { Bot, Files, GitBranch, MonitorPlay, Search } from 'lucide-react';

import { VesselMark, VesselWordmark } from '@/components/brand/wordmark';
import { Magnetic } from '@/components/magnetic';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

// ── The content ──────────────────────────────────────────────────────

/**
 * Everything in this list exists in this repository. The rule for adding a row
 * is that you can name the directory it lives in.
 */
const capabilities = [
  {
    title: 'A workbench, not a text box',
    body: 'Activity bar, explorer, editor tabs, split editors, a bottom panel and a status bar: the arrangement you already know, in a browser tab. Monaco does the editing, with a file tree you can drive from the keyboard.',
  },
  {
    title: 'Terminals with a pty behind them',
    body: 'A shell inside your workspace container, streamed over a WebSocket, with as many tabs as you want. Full-screen programs work, because the shell on the other end is the one in your container.',
  },
  {
    title: 'The dev server, beside the code',
    body: 'Your workspace runs its own dev server and Vessel gives it a hostname. The preview pane is that URL in an iframe, so what you are looking at is the application and not a screenshot of it.',
  },
  {
    title: 'Other people, visibly',
    body: 'Everyone in a workspace appears in the participant strip by name. Open a file and your teammates see it locked and who holds it. Carets and selections are drawn where they are, labelled. Terminal output is shared.',
  },
  {
    title: 'A coding agent in the workspace',
    body: 'The agent runs inside the container with your files, not against a copy of them. It writes files, runs the build, reads what broke and tries again, and the panel shows each step as it happens.',
  },
  {
    title: 'Containers that sleep',
    body: 'A workspace is a container and a volume. Leave it and it stops; come back and it resumes with your files, your installed packages and your history where you left them.',
  },
] as const;

const shared = [
  ['Participants', 'Everyone in the workspace, by name, as they join and leave.'],
  ['File locks', 'Open a file and it is yours; everyone else sees who holds it.'],
  ['Cursors', 'Carets and selections drawn in place, labelled with the person.'],
  ['Terminals', 'A colleague runs a command and the output is in your panel too.'],
  ['Teams', 'Owner, admin and member. Invitations go by email, and a workspace belongs to a team.'],
  ['Preview', "The same running dev server, in everyone's preview pane."],
] as const;

/** The pieces, named the way somebody debugging would need them named. */
const architecture = [
  {
    name: 'The workbench',
    detail: 'Next.js and Monaco in your browser. One WebSocket to the hub.',
  },
  {
    name: 'The hub',
    detail:
      'A Go service that owns the room: presence, file locks, cursors, terminals and file writes, relayed between everyone in a workspace.',
  },
  {
    name: 'The workspace',
    detail:
      'Your own container with your own volume. The terminals, the dev server and the agent all run here, and nowhere else.',
  },
  {
    name: 'The preview lane',
    detail:
      'Every workspace dev server gets a hostname of its own, so a preview is an ordinary HTTPS request to the server running in your container.',
  },
] as const;

const shell = 'mx-auto w-full max-w-[84rem] px-5 sm:px-8';

// ── The page ─────────────────────────────────────────────────────────

export default function HomePage() {
  return (
    <div className="min-h-dvh overflow-y-auto bg-vessel-bg text-vessel-text">
      <SiteHeader />

      <main>
        <Hero />
        <Capabilities />
        <Collaboration />
        <Architecture />
        <ClosingCta />
      </main>

      <SiteFooter />
    </div>
  );
}

function SiteHeader() {
  const link =
    'hidden rounded-full px-3.5 py-2 text-sm font-medium text-vessel-dim transition-colors hover:bg-vessel-text/[0.07] hover:text-vessel-text sm:block';

  return (
    <header className={cn(shell, 'flex items-center justify-between gap-4 py-5')}>
      <Link href="/" aria-label="Vessel, home" className="rounded-lg">
        <VesselWordmark />
      </Link>

      <nav className="flex items-center gap-1 sm:gap-2">
        <Link href="#inside" className={link}>
          What&rsquo;s inside
        </Link>
        <Link href="#architecture" className={link}>
          How it works
        </Link>
        {/* THE SIGN-IN LINK. The first landing page had none: the only way to
            reach /login was to type it, or to be bounced there by middleware. */}
        <Link
          href="/login"
          className="rounded-full px-3.5 py-2 text-sm font-medium text-vessel-text transition-colors hover:bg-vessel-text/[0.07]"
        >
          Sign in
        </Link>
        <Link href="/register" className={buttonVariants({ size: 'sm' })}>
          Create account
        </Link>
      </nav>
    </header>
  );
}

function Hero() {
  return (
    <section className={cn(shell, 'pt-8 sm:pt-12')}>
      <h1 className="display max-w-[16ch] text-[clamp(3.1rem,9.2vw,8.25rem)] leading-[0.86]">
        Your development environment, at a URL.
      </h1>

      <div className="mt-8 grid gap-8 sm:mt-12 lg:grid-cols-[minmax(0,38rem)_1fr] lg:items-end">
        {/*
          THE PARAGRAPH. One, and it says what the thing is rather than how it
          feels. If a sentence here cannot be traced to something in this
          repository, it does not belong on the page.
        */}
        <p className="text-lg leading-relaxed text-vessel-dim">
          Vessel is a web IDE with a coding agent living in the workspace. Open a
          tab and you get an explorer, tabbed and split editors, a panel and a
          status bar, wired to a container of your own: terminals attached to a
          pty, your dev server behind its own hostname with a live preview beside
          the code, and an agent that edits those same files, runs the build and
          reads what broke. Invite your team and you are all in one room.
        </p>

        <div className="flex flex-wrap items-center gap-3 lg:justify-end">
          <Magnetic>
            <Link href="/register" className={buttonVariants({ size: 'lg' })}>
              Create an account
            </Link>
          </Magnetic>
          <Link href="/login" className={buttonVariants({ size: 'lg', variant: 'outline' })}>
            Sign in
          </Link>
        </div>
      </div>

      <WorkbenchSketch />
    </section>
  );
}

/**
 * A drawing of the workbench, in divs.
 *
 * Deliberately not a screenshot: a screenshot goes stale the first time the
 * chrome moves. This is the arrangement — activity bar, side bar, editor,
 * preview, panel, status bar — in the product's own tokens, so it changes
 * colour when the product does.
 */
function WorkbenchSketch() {
  return (
    <div
      aria-hidden="true"
      className="mt-12 overflow-hidden rounded-t-[1.75rem] border border-b-0 border-vessel-line-strong bg-vessel-surface sm:mt-16"
    >
      <div className="flex items-center justify-between bg-vessel-bg-deep px-4 py-2.5">
        <span className="flex items-center gap-2.5 text-xs font-medium text-vessel-dim">
          <VesselMark className="size-4 text-vessel-text" />
          recipe-box
        </span>
        <span className="flex -space-x-1.5">
          {['bg-vessel-accent', 'bg-vessel-accent-2', 'bg-vessel-warn'].map((tone) => (
            <span key={tone} className={cn('size-5 rounded-full border-2 border-vessel-bg-deep', tone)} />
          ))}
        </span>
      </div>

      <div className="flex h-[21rem] text-xs sm:h-[27rem]">
        <div className="hidden w-12 shrink-0 flex-col items-center gap-1.5 bg-vessel-bg-deep py-3 sm:flex">
          {[Files, Search, GitBranch, Bot, MonitorPlay].map((Icon, i) => (
            <span
              key={i}
              className={cn(
                'flex size-9 items-center justify-center rounded-xl',
                i === 0 ? 'bg-vessel-accent text-vessel-on-accent' : 'text-vessel-muted',
              )}
            >
              <Icon className="size-[1.05rem]" />
            </span>
          ))}
        </div>

        <div className="hidden w-52 shrink-0 border-r border-vessel-line p-3 font-mono text-vessel-muted md:block">
          <p className="mb-2 font-sans text-xs font-semibold text-vessel-dim">Explorer</p>
          {['app/', '  page.tsx', '  layout.tsx', 'components/', 'lib/', 'package.json'].map(
            (row) => (
              <p
                key={row}
                className={cn(
                  '-mx-1.5 truncate whitespace-pre rounded-md px-1.5 py-1 leading-5',
                  row === '  page.tsx' && 'bg-vessel-text/[0.08] text-vessel-text',
                )}
              >
                {row}
              </p>
            ),
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-1 bg-vessel-bg-deep px-2 py-1.5 text-vessel-muted">
            <span className="rounded-full bg-vessel-elevated px-3 py-1 text-vessel-text">page.tsx</span>
            <span className="px-3 py-1">layout.tsx</span>
          </div>

          <div className="flex min-h-0 flex-1">
            <div className="min-w-0 flex-1 space-y-1.5 bg-vessel-bg p-4 font-mono leading-5">
              {[
                ['export default function', 'Page() {'],
                ['  return', '<main>'],
                ['    <h1>', 'Hello from your workspace</h1>'],
                ['  </main>', ''],
                ['}', ''],
              ].map(([a, b], i) => (
                <p key={i} className="truncate whitespace-pre">
                  <span className="text-vessel-accent">{a}</span>{' '}
                  <span className="text-vessel-dim">{b}</span>
                </p>
              ))}
            </div>

            <div className="hidden w-[38%] shrink-0 flex-col border-l border-vessel-line lg:flex">
              <p className="bg-vessel-surface px-3 py-2 text-vessel-muted">
                Preview of port <span className="font-mono">3000</span>
              </p>
              <div className="flex flex-1 items-center justify-center bg-vessel-on-field p-6">
                <p className="display text-3xl text-vessel-field">Hello from your workspace</p>
              </div>
            </div>
          </div>

          <div className="h-24 shrink-0 border-t border-vessel-line bg-vessel-surface p-3 font-mono text-vessel-muted">
            <p className="font-sans text-xs font-semibold text-vessel-dim">Terminal</p>
            <p className="mt-1.5 text-vessel-text">$ pnpm dev</p>
            <p>ready on http://localhost:3000</p>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between bg-vessel-field px-4 py-1.5 text-[0.6875rem] text-vessel-on-field/85">
        <span>Connected, container running</span>
        <span>TypeScript JSX</span>
      </div>
    </div>
  );
}

function Capabilities() {
  return (
    <section id="inside" className="scroll-mt-10 border-t border-vessel-line-strong bg-vessel-surface">
      <div className={cn(shell, 'grid gap-x-16 gap-y-10 py-20 sm:py-28 lg:grid-cols-[minmax(0,24rem)_1fr]')}>
        <div className="lg:sticky lg:top-10 lg:self-start">
          <h2 className="display text-5xl sm:text-6xl">What&rsquo;s inside a workspace</h2>
          <p className="mt-5 max-w-sm text-vessel-muted">
            Six things, all of them built. Nothing on this page is a roadmap item.
          </p>
        </div>

        <ul className="divide-y divide-vessel-line border-y border-vessel-line">
          {capabilities.map(({ title, body }) => (
            <li key={title} className="grid gap-x-10 gap-y-2 py-7 md:grid-cols-[minmax(0,17rem)_1fr]">
              <h3 className="display text-2xl leading-[1.05]">{title}</h3>
              <p className="max-w-[62ch] leading-relaxed text-vessel-dim">{body}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/**
 * The collaboration section, including the part that is not finished.
 *
 * A landing page that promised live collaborative editing would be repeating
 * the claim the M3 review refused to make: the hub relays presence, locks,
 * cursors and saves, and does not yet relay a keystroke. Saying so costs a
 * sentence and is the difference between a description and a pitch.
 */
function Collaboration() {
  return (
    <section className="bg-vessel-field text-vessel-on-field">
      <div className={cn(shell, 'grid gap-x-16 gap-y-12 py-20 sm:py-28 lg:grid-cols-2')}>
        <div>
          <h2 className="display text-5xl sm:text-7xl">One workspace, several people</h2>
          <p className="mt-7 max-w-xl text-lg leading-relaxed text-vessel-on-field/90">
            A team in Vessel shares workspaces, not screenshots of them. Invite
            somebody by email, give them a role, and they open the same container
            you are in: same files, same terminals, same running dev server.
          </p>
          <p className="mt-4 max-w-xl leading-relaxed text-vessel-on-field/75">
            Presence, file locks, carets and selections travel between browsers in
            tens of milliseconds. Edits to a file&rsquo;s text arrive when it is
            saved. Character-by-character sync is the next thing being built, and
            we would rather say that here than let you find out.
          </p>
        </div>

        <dl className="divide-y divide-vessel-on-field/20 border-y border-vessel-on-field/20 lg:mt-3">
          {shared.map(([term, description]) => (
            <div key={term} className="grid gap-x-8 gap-y-1 py-4 sm:grid-cols-[9rem_1fr]">
              <dt className="font-semibold">{term}</dt>
              <dd className="text-vessel-on-field/80">{description}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

function Architecture() {
  return (
    <section id="architecture" className={cn(shell, 'scroll-mt-10 py-20 sm:py-28')}>
      <h2 className="display text-5xl sm:text-6xl">How it fits together</h2>
      <p className="mt-5 max-w-xl text-vessel-muted">
        There are four pieces, and they are worth knowing: when something
        misbehaves, it is one of them.
      </p>

      <ul className="mt-12 grid border-t border-vessel-line-strong sm:grid-cols-2 lg:grid-cols-4">
        {architecture.map(({ name, detail }) => (
          <li
            key={name}
            className="border-b border-vessel-line py-6 sm:pr-8 lg:border-b-0 lg:border-r lg:px-6 lg:first:pl-0 lg:last:border-r-0 lg:last:pr-0"
          >
            <h3 className="display text-2xl">{name}</h3>
            <p className="mt-3 text-sm leading-relaxed text-vessel-dim">{detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ClosingCta() {
  return (
    <section className="bg-vessel-accent text-vessel-on-accent">
      <div className={cn(shell, 'grid gap-10 py-20 sm:py-24 lg:grid-cols-[1fr_auto] lg:items-end')}>
        <div>
          <h2 className="display text-[clamp(3.25rem,9vw,8rem)] leading-[0.86]">Open a workspace</h2>
          <p className="mt-6 max-w-lg text-lg leading-relaxed text-vessel-on-accent/85">
            Create an account, start a workspace from a template, and the container
            is running by the time the editor has finished loading.
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          <Link
            href="/register"
            className={cn(
              buttonVariants({ size: 'lg' }),
              'bg-vessel-on-accent text-vessel-accent focus-visible:ring-vessel-on-accent focus-visible:ring-offset-vessel-accent',
            )}
          >
            Create an account
          </Link>
          <Link
            href="/login"
            className={cn(
              buttonVariants({ size: 'lg', variant: 'outline' }),
              'border-vessel-on-accent/50 text-vessel-on-accent hover:bg-vessel-on-accent/10 focus-visible:ring-vessel-on-accent focus-visible:ring-offset-vessel-accent',
            )}
          >
            Sign in
          </Link>
        </div>
      </div>
    </section>
  );
}

function SiteFooter() {
  return (
    <footer className="bg-vessel-bg-deep">
      <div className={cn(shell, 'flex flex-col items-start justify-between gap-5 py-8 sm:flex-row sm:items-center')}>
        <VesselWordmark />
        <nav className="flex items-center gap-6 text-sm text-vessel-muted">
          <Link href="/login" className="rounded transition-colors hover:text-vessel-text">
            Sign in
          </Link>
          <Link href="/register" className="rounded transition-colors hover:text-vessel-text">
            Create account
          </Link>
        </nav>
        <p className="text-sm text-vessel-muted">© {new Date().getFullYear()} Vessel</p>
      </div>
    </footer>
  );
}
