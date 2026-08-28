/**
 * The Vessel landing page.
 *
 * WHAT WAS DELETED, AND WHY IT HAD TO BE. The previous page sold a product that
 * does not exist: three priced plans ($0 / $19 a month / $49 a month) for a
 * platform with no billing surface a user can reach, a "99.9% Uptime SLA" for a
 * deployment running on one laptop with no SLA and no uptime measurement of any
 * kind, three testimonials from named people at named companies who have never
 * used it, and a FAQ promising SSO/SAML, audit logs, custom Docker images and a
 * 14-day free trial. Each of those is a claim a reader would act on. They are
 * quoted in full in `.agent/logs.md` under T093 so that deleting them is on the
 * record rather than silent.
 *
 * WHAT REPLACED THEM: what is in this repository. Every capability named below
 * has code behind it, and the ones that are partly built say so in the same
 * sentence — the collaboration section says outright that text arrives on save,
 * because that is what the hub does today (the M3 review, and the expected
 * failure in `e2e/collab.spec.ts`).
 *
 * A SERVER COMPONENT. The old page was `'use client'` for one accordion. Nothing
 * here needs a browser, so nothing here ships to one.
 */

import Link from 'next/link';

import {
  Boxes,
  FolderTree,
  GitBranch,
  MonitorPlay,
  Sparkles,
  SquareTerminal,
  UsersRound,
} from 'lucide-react';

import { VesselWordmark } from '@/components/brand/wordmark';

// ── The content ──────────────────────────────────────────────────────

/**
 * Everything in this list exists in this repository. The rule for adding a row
 * is that you can name the directory it lives in.
 */
const capabilities = [
  {
    icon: FolderTree,
    title: 'A workbench, not a text box',
    body: 'Activity bar, explorer, editor tabs, split editors, a bottom panel and a status bar — the VS Code arrangement, in a browser tab. Monaco does the editing, with a file tree you can drive from the keyboard.',
  },
  {
    icon: SquareTerminal,
    title: 'Real terminals',
    body: 'Not a command runner. A pty inside your workspace container, streamed over a WebSocket, with as many tabs as you want. Full-screen programs work because it is a real terminal.',
  },
  {
    icon: MonitorPlay,
    title: 'The dev server, beside the code',
    body: 'Your workspace runs its own dev server and Vessel gives it a hostname. The preview pane is that URL in an iframe, so what you are looking at is the application, not a screenshot of it.',
  },
  {
    icon: UsersRound,
    title: 'Other people, visibly',
    body: 'Everyone in a workspace appears in the participant strip by name. Open a file and your teammates see it locked and who holds it. Carets and selections are drawn where they are, labelled. Terminal output is shared.',
  },
  {
    icon: Sparkles,
    title: 'A coding agent in the workspace',
    body: 'The agent runs inside the container with your files, not against a copy of them. It writes files, runs the build, reads what broke and tries again, and the panel shows each step as it happens.',
  },
  {
    icon: Boxes,
    title: 'Containers that sleep',
    body: 'A workspace is a container and a volume. Leave it and it stops; come back and it resumes with your files, your installed packages and your history where you left them.',
  },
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
      'Every workspace dev server gets a hostname of its own, so a preview is a real request to a real server over TLS.',
  },
] as const;

// ── The page ─────────────────────────────────────────────────────────

export default function HomePage() {
  return (
    <div className="min-h-dvh overflow-y-auto bg-vessel-bg text-vessel-text">
      {/* One soft light from above. It is the only decoration on the page. */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            'radial-gradient(ellipse 60% 45% at 50% -8%, var(--vessel-glow-soft) 0%, transparent 70%)',
        }}
      />

      <div className="relative">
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
    </div>
  );
}

function SiteHeader() {
  return (
    <header className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-6 py-5">
      <Link href="/" aria-label="Vessel, home">
        <VesselWordmark gradientId="vessel-header-hull" />
      </Link>

      <nav className="flex items-center gap-1 sm:gap-3">
        <Link
          href="#inside"
          className="hidden rounded-lg px-3 py-2 font-dm-sans text-sm text-vessel-muted transition-colors hover:text-vessel-text sm:block"
        >
          What&rsquo;s inside
        </Link>
        <Link
          href="#architecture"
          className="hidden rounded-lg px-3 py-2 font-dm-sans text-sm text-vessel-muted transition-colors hover:text-vessel-text sm:block"
        >
          How it works
        </Link>
        {/* THE SIGN-IN LINK. The previous landing page had none: the only way to
            reach /login was to type it, or to be bounced there by middleware. */}
        <Link
          href="/login"
          className="rounded-lg px-3 py-2 font-dm-sans text-sm font-medium text-vessel-text transition-colors hover:text-vessel-accent"
        >
          Sign in
        </Link>
        <Link
          href="/register"
          className="rounded-lg bg-vessel-accent px-4 py-2 font-syne text-sm font-bold text-vessel-on-accent transition-all hover:brightness-110"
        >
          Create account
        </Link>
      </nav>
    </header>
  );
}

function Hero() {
  return (
    <section className="mx-auto max-w-6xl px-6 pb-16 pt-14 sm:pb-24 sm:pt-20">
      <p className="font-dm-mono text-xs uppercase tracking-[0.2em] text-vessel-accent">
        A web IDE with the agent inside the workspace
      </p>

      <h1 className="mt-5 max-w-3xl font-syne text-4xl font-bold leading-[1.08] tracking-tight sm:text-6xl">
        Your development environment,
        <br className="hidden sm:block" /> at a URL.
      </h1>

      {/*
        THE PARAGRAPH. One, and it says what the thing is rather than how it
        feels. If a sentence here cannot be traced to something in this
        repository, it does not belong on the page.
      */}
      <p className="mt-6 max-w-2xl font-dm-sans text-lg leading-relaxed text-vessel-dim">
        Vessel is a web IDE with a coding agent living in the workspace. Open a
        tab and you get the full VS Code arrangement — explorer, tabbed and split
        editors, a panel, a status bar — wired to a container of your own: real
        terminals with a real pty, your dev server running behind its own
        hostname with a live preview beside the code, and an agent that edits
        those same files, runs the build and reads what broke. Invite your team
        and you are all in one room: you can see who is here, which files they
        have open, and where their cursors are.
      </p>

      <div className="mt-9 flex flex-wrap items-center gap-3">
        <Link
          href="/register"
          className="rounded-xl bg-vessel-accent px-6 py-3 font-syne text-sm font-bold text-vessel-on-accent transition-all hover:-translate-y-0.5 hover:brightness-110"
          style={{ boxShadow: '0 0 30px var(--vessel-glow)' }}
        >
          Create an account
        </Link>
        <Link
          href="/login"
          className="rounded-xl border border-vessel-line bg-vessel-raised px-6 py-3 font-syne text-sm font-bold text-vessel-text transition-colors hover:border-vessel-accent/40"
        >
          Sign in
        </Link>
      </div>

      <WorkbenchSketch />
    </section>
  );
}

/**
 * A drawing of the workbench, in divs.
 *
 * Deliberately not a screenshot: a screenshot goes stale the first time the
 * chrome moves, and the old page shipped `<Image src="/images/cover.png">`
 * pointing at a file that is not in `public/`. This is the arrangement — bar,
 * sidebar, editor, panel — and it cannot rot.
 */
function WorkbenchSketch() {
  return (
    <div
      aria-hidden="true"
      className="mt-16 overflow-hidden rounded-2xl border border-vessel-line bg-vessel-surface"
      style={{ boxShadow: '0 0 60px var(--vessel-glow-soft)' }}
    >
      <div className="flex items-center gap-2 border-b border-vessel-line bg-vessel-raised px-4 py-2.5">
        <span className="size-2.5 rounded-full bg-vessel-danger/70" />
        <span className="size-2.5 rounded-full bg-vessel-warn/70" />
        <span className="size-2.5 rounded-full bg-vessel-ok/70" />
        <span className="ml-3 font-dm-mono text-xs text-vessel-muted">
          vessel · workspace
        </span>
      </div>

      <div className="flex h-[19rem] text-xs sm:h-[23rem]">
        <div className="hidden w-11 shrink-0 flex-col items-center gap-4 border-r border-vessel-line bg-vessel-raised py-4 sm:flex">
          {[FolderTree, GitBranch, Sparkles, SquareTerminal].map((Icon, i) => (
            <Icon
              key={i}
              className={i === 0 ? 'size-4 text-vessel-accent' : 'size-4 text-vessel-muted'}
            />
          ))}
        </div>

        <div className="hidden w-48 shrink-0 border-r border-vessel-line p-3 font-dm-mono text-vessel-muted sm:block">
          <p className="mb-2 text-[10px] uppercase tracking-widest">Explorer</p>
          {['app/', '  page.tsx', '  layout.tsx', 'components/', 'lib/', 'package.json'].map(
            (row) => (
              <p key={row} className="truncate py-0.5 leading-5">
                {row}
              </p>
            ),
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 gap-px border-b border-vessel-line bg-vessel-raised font-dm-mono text-vessel-muted">
            <span className="border-b-2 border-vessel-accent bg-vessel-surface px-3 py-2 text-vessel-text">
              page.tsx
            </span>
            <span className="px-3 py-2">layout.tsx</span>
          </div>

          <div className="min-h-0 flex-1 space-y-1.5 p-4 font-dm-mono leading-5">
            {[
              ['export default function', 'Page'],
              ['  return', '<main>'],
              ['    <h1>', 'Hello from your workspace'],
              ['  </main>', ''],
              ['}', ''],
            ].map(([a, b], i) => (
              <p key={i} className="truncate">
                <span className="text-vessel-accent-2">{a}</span>{' '}
                <span className="text-vessel-dim">{b}</span>
              </p>
            ))}
          </div>

          <div className="h-24 shrink-0 border-t border-vessel-line bg-vessel-bg-deep p-3 font-dm-mono text-vessel-muted">
            <p className="text-[10px] uppercase tracking-widest">Terminal</p>
            <p className="mt-1.5 text-vessel-ok">$ pnpm dev</p>
            <p className="text-vessel-dim">ready — http://localhost:3000</p>
          </div>
        </div>
      </div>
    </div>
  );
}

function Capabilities() {
  return (
    <section id="inside" className="mx-auto max-w-6xl scroll-mt-16 px-6 py-16 sm:py-24">
      <h2 className="font-syne text-3xl font-bold tracking-tight sm:text-4xl">
        What&rsquo;s inside a workspace
      </h2>
      <p className="mt-3 max-w-2xl font-dm-sans text-vessel-muted">
        Six things, all of them built. Nothing on this page is a roadmap item.
      </p>

      <ul className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {capabilities.map(({ icon: Icon, title, body }) => (
          <li
            key={title}
            className="rounded-xl border border-vessel-line bg-vessel-raised p-5 transition-colors hover:border-vessel-accent/30"
          >
            <Icon className="size-5 text-vessel-accent" aria-hidden="true" />
            <h3 className="mt-3 font-syne text-base font-semibold">{title}</h3>
            <p className="mt-2 font-dm-sans text-sm leading-relaxed text-vessel-muted">
              {body}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The collaboration section, including the part that is not finished.
 *
 * A landing page that said "real-time collaborative editing" would be repeating
 * the claim the M3 review refused to make: the hub relays presence, locks,
 * cursors and saves, and does not yet relay a keystroke. Saying so costs a
 * sentence and is the difference between a description and a pitch.
 */
function Collaboration() {
  return (
    <section className="border-y border-vessel-line bg-vessel-surface/40">
      <div className="mx-auto grid max-w-6xl gap-10 px-6 py-16 sm:py-24 lg:grid-cols-2">
        <div>
          <h2 className="font-syne text-3xl font-bold tracking-tight sm:text-4xl">
            One workspace, several people
          </h2>
          <p className="mt-4 font-dm-sans leading-relaxed text-vessel-dim">
            A team in Vessel shares workspaces, not screenshots of them. Invite
            somebody by email, give them a role, and they open the same container
            you are in — same files, same terminals, same running dev server.
          </p>
          <p className="mt-4 font-dm-sans leading-relaxed text-vessel-muted">
            Presence, file locks, carets and selections travel between browsers in
            tens of milliseconds. Edits to a file&rsquo;s text arrive when it is
            saved — character-by-character sync is the next thing being built, and
            we would rather say that here than let you find out.
          </p>
        </div>

        <ul className="grid gap-3 sm:grid-cols-2">
          {[
            ['Participants', 'Everyone in the workspace, by name, as they join and leave.'],
            ['File locks', 'Open a file and it is yours; everyone else sees who holds it.'],
            ['Cursors', 'Carets and selections drawn in place, labelled with the person.'],
            ['Terminals', 'A colleague runs a command and the output is in your panel too.'],
            ['Teams', 'Owner, admin and member — invitations by email, workspaces attached to a team.'],
            ['Preview', "The same running dev server, in everyone's preview pane."],
          ].map(([title, body]) => (
            <li key={title} className="rounded-xl border border-vessel-line bg-vessel-bg p-4">
              <h3 className="font-dm-mono text-xs uppercase tracking-widest text-vessel-accent">
                {title}
              </h3>
              <p className="mt-2 font-dm-sans text-sm leading-relaxed text-vessel-muted">
                {body}
              </p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Architecture() {
  return (
    <section id="architecture" className="mx-auto max-w-6xl scroll-mt-16 px-6 py-16 sm:py-24">
      <h2 className="font-syne text-3xl font-bold tracking-tight sm:text-4xl">
        How it fits together
      </h2>
      <p className="mt-3 max-w-2xl font-dm-sans text-vessel-muted">
        Four pieces. Worth knowing, because when something misbehaves it is one
        of them.
      </p>

      <ol className="mt-10 grid gap-4 md:grid-cols-2">
        {architecture.map(({ name, detail }, i) => (
          <li
            key={name}
            className="flex gap-4 rounded-xl border border-vessel-line bg-vessel-raised p-5"
          >
            <span className="font-dm-mono text-sm text-vessel-accent">
              {String(i + 1).padStart(2, '0')}
            </span>
            <div>
              <h3 className="font-syne text-base font-semibold">{name}</h3>
              <p className="mt-1.5 font-dm-sans text-sm leading-relaxed text-vessel-muted">
                {detail}
              </p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function ClosingCta() {
  return (
    <section className="mx-auto max-w-6xl px-6 pb-20">
      <div
        className="rounded-2xl border border-vessel-line bg-vessel-raised px-6 py-14 text-center"
        style={{ boxShadow: '0 0 60px var(--vessel-glow-soft)' }}
      >
        <h2 className="font-syne text-3xl font-bold tracking-tight sm:text-4xl">
          Open a workspace
        </h2>
        <p className="mx-auto mt-3 max-w-lg font-dm-sans text-vessel-muted">
          Create an account, start a workspace from a template, and the container
          is running by the time the editor has finished loading.
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Link
            href="/register"
            className="rounded-xl bg-vessel-accent px-6 py-3 font-syne text-sm font-bold text-vessel-on-accent transition-all hover:-translate-y-0.5 hover:brightness-110"
          >
            Create an account
          </Link>
          <Link
            href="/login"
            className="rounded-xl border border-vessel-line px-6 py-3 font-syne text-sm font-bold text-vessel-text transition-colors hover:border-vessel-accent/40"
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
    <footer className="border-t border-vessel-line">
      <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-4 px-6 py-8 sm:flex-row">
        <VesselWordmark gradientId="vessel-footer-hull" markClassName="size-7" />
        <nav className="flex items-center gap-5 font-dm-sans text-sm text-vessel-muted">
          <Link href="/login" className="transition-colors hover:text-vessel-text">
            Sign in
          </Link>
          <Link href="/register" className="transition-colors hover:text-vessel-text">
            Create account
          </Link>
        </nav>
        <p className="font-dm-mono text-xs text-vessel-muted">
          © {new Date().getFullYear()} Vessel
        </p>
      </div>
    </footer>
  );
}
