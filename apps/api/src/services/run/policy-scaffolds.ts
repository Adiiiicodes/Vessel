// Prompt POLICY, part 2 of 3: the scaffold preambles and the companion-backend
// directives — the blocks that describe WHICH WORKSPACE the model is standing in.
//
// Kept beside the rules rather than folded into them because the two compose in
// one direction only: a preamble is a list of rules plus the workspace's own
// non-negotiables, and no rule may reach back for a preamble.

import { VERIFY_BUILD_INSTRUCTION } from '../sandbox/verify-build.js';
import {
  AUTH_RULE,
  BUILD_ISOLATION_RULE,
  CURATED_LIBRARY_READ_RULE,
  FUNCTIONALITY_RULE,
  IDENTITY_RULE,
  MISSING_PRIMITIVES_RULE,
  MOTION_BASELINE_RULE,
  NO_HYPE_COPY_RULE,
  PRODUCT_SKILLS_RULE,
  TYPOGRAPHY_RULE,
  VISUAL_DIRECTION_RULE,
  WRITE_EARLY_RULE,
} from './policy-rules.js';

export const SCAFFOLD_PREAMBLE: Record<'web' | 'web-db' | 'mobile' | 'web-experience', string> = {
  web:
    'This workspace (/app) is ALREADY a working Next.js 14 App Router + TypeScript + ' +
    'Tailwind CSS + shadcn/ui project: package.json, app/page.tsx, app/layout.tsx, ' +
    'components/, lib/, and node_modules are all present and installed. Read AGENTS.md ' +
    'for the full conventions and follow it.\n\n' +
    'Build the requested product by EDITING these existing files — this is a React/Next.js ' +
    'app, NOT a static site:\n' +
    '- The home page is app/page.tsx — EDIT it. NEVER create raw .html files (no index.html, ' +
    'no *.html anywhere).\n' +
    '- Add pages as app/<route>/page.tsx and reusable components under components/.\n' +
    '- Style with Tailwind utilities + the existing shadcn primitives. The motion library (motion / gsap / lenis) IS installed and you should use it through components/motion/*, but do NOT add any OTHER npm ' +
    'dependencies (the sandbox is offline — npm install fails).\n' +
    `- When finished, ${VERIFY_BUILD_INSTRUCTION}. Fix any real errors it reports, then stop.
` +
    BUILD_ISOLATION_RULE +
    FUNCTIONALITY_RULE +
    MOTION_BASELINE_RULE +
    TYPOGRAPHY_RULE +
    VISUAL_DIRECTION_RULE +
    MISSING_PRIMITIVES_RULE +
    IDENTITY_RULE +
    PRODUCT_SKILLS_RULE +
    WRITE_EARLY_RULE +
    CURATED_LIBRARY_READ_RULE +
    NO_HYPE_COPY_RULE +
    '\nNow build this:',
  'web-experience':
    'This workspace (/app) is ALREADY a working Next.js 14 App Router + TypeScript + ' +
    'Tailwind CSS + shadcn/ui project that ALSO has a pre-built MOTION + 3D component ' +
    'library installed (motion, gsap, lenis, three / @react-three): package.json, ' +
    'app/page.tsx, app/layout.tsx, components/ (including components/motion/ and ' +
    'components/three/), lib/ (including lib/motion/presets.ts + lib/motion/theme.ts), and ' +
    'node_modules are all present and installed. Read AGENTS.md for the full conventions ' +
    'and follow it.\n\n' +
    'Build the requested product by EDITING these existing files — this is a React/Next.js ' +
    'app, NOT a static site:\n' +
    '- app/page.tsx is ALREADY a working animated example page. EDIT and restructure it into ' +
    'the requested product — do NOT start from scratch and do NOT create raw .html files (no ' +
    'index.html, no *.html anywhere).\n' +
    '- Add pages as app/<route>/page.tsx and reusable components under components/.\n' +
    '- Style with Tailwind utilities + the existing shadcn primitives. The motion and 3D ' +
    'libraries above ARE installed and you should use them (through the pre-built components ' +
    'in components/motion/ and components/three/), but do NOT add any OTHER npm dependency — ' +
    'the sandbox is offline, so npm install fails.\n' +
    `- When finished, ${VERIFY_BUILD_INSTRUCTION}. Fix any real errors it reports, then stop.
` +
    BUILD_ISOLATION_RULE +
    FUNCTIONALITY_RULE +
    TYPOGRAPHY_RULE +
    VISUAL_DIRECTION_RULE +
    MISSING_PRIMITIVES_RULE +
    IDENTITY_RULE +
    PRODUCT_SKILLS_RULE +
    WRITE_EARLY_RULE +
    CURATED_LIBRARY_READ_RULE +
    NO_HYPE_COPY_RULE +
    '\nNow build this:',
  'web-db':
    'This workspace (/app) is ALREADY a working Next.js 14 App Router + TypeScript + ' +
    'Tailwind + shadcn/ui project WITH a Postgres data layer wired up (Drizzle ORM + ' +
    '@neondatabase/serverless): package.json, app/, components/, lib/db/ (schema.ts + ' +
    'index.ts), drizzle.config.ts and node_modules are all present and installed. Read ' +
    'AGENTS.md — it explains the data layer in detail — and follow it.\n\n' +
    'Build the requested product by EDITING these existing files — a React/Next.js app with ' +
    'a REAL database, NOT a static site and NOT an in-memory / JSON-file / localStorage store:\n' +
    '- Define your tables in lib/db/schema.ts using pgTable(...) and column helpers from ' +
    "'drizzle-orm/pg-core'. Query them through the db client exported from lib/db/index.ts.\n" +
    '- Persist ALL application data to the database via Drizzle (from Server Actions or Route ' +
    'Handlers). NEVER use fs, localStorage, or module-level arrays for data that should ' +
    'survive a refresh.\n' +
    '- The connection string is injected at runtime as process.env.DATABASE_URL (already ' +
    'wired in lib/db/index.ts). Do NOT hardcode it, and do NOT run db:push/db:generate ' +
    'yourself — the platform applies your schema to the database after codegen.\n' +
    '- The home page is app/page.tsx — EDIT it. NEVER create raw .html files. Add pages as ' +
    'app/<route>/page.tsx and components under components/.\n' +
    '- Style with Tailwind + the existing shadcn primitives. The motion library (motion / gsap / lenis) IS installed and you should use it through components/motion/*, but do NOT add any OTHER npm dependencies ' +
    '(the sandbox is offline).\n' +
    `- When finished, ${VERIFY_BUILD_INSTRUCTION}. Fix any real errors it reports, then stop.
` +
    BUILD_ISOLATION_RULE +
    FUNCTIONALITY_RULE +
    MOTION_BASELINE_RULE +
    TYPOGRAPHY_RULE +
    VISUAL_DIRECTION_RULE +
    MISSING_PRIMITIVES_RULE +
    IDENTITY_RULE +
    PRODUCT_SKILLS_RULE +
    AUTH_RULE +
    WRITE_EARLY_RULE +
    CURATED_LIBRARY_READ_RULE +
    NO_HYPE_COPY_RULE +
    '\nNow build this:',
  mobile:
    'This workspace (/app) is ALREADY a working Expo (React Native) + TypeScript project: ' +
    'package.json, App.tsx / the app entry, and node_modules are present and installed. ' +
    'Read AGENTS.md for the conventions and follow it.\n\n' +
    'Build the requested product by EDITING the existing React Native screens/components — ' +
    'do NOT scaffold a new project and do NOT add new npm dependencies (the sandbox is ' +
    'offline). When finished, typecheck and stop.\n' +
    BUILD_ISOLATION_RULE +
    FUNCTIONALITY_RULE +
    PRODUCT_SKILLS_RULE +
    WRITE_EARLY_RULE +
    NO_HYPE_COPY_RULE +
    '\nNow build this:',
};

/**
 * Which companion-backend directives a run gets. The three cases describe THREE
 * DIFFERENT workspaces and must not share prose:
 *   • greenfield-mobile — our own Expo template, where `@/lib/api`, `apiFetch` and
 *     `EXPO_PUBLIC_API_URL` really are pre-wired.
 *   • extend-mobile / extend-web — a CLONED user repo, where none of that exists.
 *     Sending the greenfield text here lies to the agent: it is told to import
 *     helpers that are absent, and told nothing about rewiring the code that IS
 *     present (which is the entire point of D4).
 */
/**
 * The WEBSITE half of a restructured dual workspace (see outputDirFor). Named
 * because a dual's ONE companion backend lives here — staged here, booted here,
 * and looked for here by the mobile lane when it needs the base URL.
 */
export const DUAL_WEB_DIR = '/app/website';

export type CompanionBackendMode =
  | 'greenfield-mobile'
  | 'extend-mobile'
  | 'extend-web'
  | 'dual-web'
  | 'dual-mobile';

// Appended to a MOBILE build prompt when the app ships a companion Node backend
// (/app/server). Tells the engine the app is full-stack: build real persistence
// through the Fastify+Drizzle server and call it from the app via EXPO_PUBLIC_API_URL.
export const MOBILE_BACKEND_PREAMBLE =
  '\n\n--- Companion API backend (this app is FULL-STACK) ---\n' +
  'This app has a companion backend server in the `server/` folder (Fastify + TypeScript + ' +
  'Drizzle ORM + Postgres). The app and the backend are ONE product — build them together:\n' +
  '- Persist ALL real data through the backend. Define tables in server/src/db/schema.ts, add ' +
  'REST route modules under server/src/routes/ (register each in server/src/index.ts), and ' +
  'read server/AGENTS.md for the backend conventions. Do NOT run db:push yourself — the ' +
  'platform applies your schema at preview boot.\n' +
  "- In the app, fetch that data with `apiFetch` from `@/lib/api` (already wired) — e.g. " +
  "`const { items } = await apiFetch('/items')` and " +
  "`await apiFetch('/items', { method: 'POST', body: JSON.stringify({ title }) })`. NEVER keep " +
  'data that should persist only in React state or in-memory arrays — round-trip it through the backend.\n' +
  '- The backend base URL is injected as EXPO_PUBLIC_API_URL — never hard-code a URL. Network ' +
  'calls to it WORK at runtime (in the preview and the built app), even though you cannot ' +
  'install new packages during the build.\n' +
  '- If the product has accounts/sign-in, implement REAL auth: a users table + /auth/register + ' +
  '/auth/login on the backend (hash passwords, return a Bearer token via the wired helpers), then ' +
  '`setAuthToken(token)` from `@/lib/api` in the app so later calls are authenticated.\n' +
  '- Keep the app and backend in lock-step: every screen that shows or edits data calls a real ' +
  'backend route that reads/writes the database. Typecheck BOTH (app + `npx tsc --noEmit` inside server/).\n';

/**
 * DUAL (web + mobile) — the ONE contract both lanes are given, byte-identical.
 *
 * THE DEFECT THIS EXISTS FOR. A `target: 'both'` run fans out to two engines
 * that run CONCURRENTLY in the same container and never see each other's
 * output. Given only "build the product", each lane invents its own product:
 * gen c9e7ee62 shipped a web app about one book and a mobile app about a
 * different book, with no backend anywhere. "Shared data between web and app"
 * was the literal request.
 *
 * Two lanes that cannot talk can still agree — but ONLY on something decided
 * BEFORE either starts. That is what this block is: a pre-declared route
 * convention plus the brief's own product facts, appended verbatim to both
 * prompts. Any text that differs between the lanes cannot be relied on for
 * agreement, so this constant must never be built per-engine.
 *
 * OWNERSHIP is stated because concurrency makes it load-bearing: two engines
 * both editing `server/src/db/schema.ts` is a lost write, not a merge. The web
 * lane owns the server (it is staged into the WEBSITE workspace, which is also
 * the lane the preview boots the backend from — see bootMobileBackendBestEffort
 * and its MOBILE LANE EXCEPTION); the mobile lane consumes it over HTTP.
 */
export const DUAL_SHARED_API_CONTRACT =
  '\n\n--- ONE product, TWO clients, ONE backend (read this before writing anything) ---\n' +
  'This project is being built as a WEBSITE and a MOBILE APP **at the same time, by two ' +
  'separate agents that cannot see each other**. They are two front doors onto the SAME ' +
  'product and the SAME data. Everything below is fixed in advance precisely so both halves ' +
  'end up agreeing — treat it as a contract, not a suggestion.\n' +
  '- THE BACKEND IS SHARED AND IT IS THE SINGLE SOURCE OF TRUTH. It is a Fastify + TypeScript ' +
  '+ Drizzle ORM + Postgres server that lives in the WEBSITE workspace under `server/`, and it ' +
  'serves BOTH halves over HTTP on one base URL.\n' +
  '- REST CONVENTION (fixed, so both halves can be written against it blind). For every core ' +
  'entity named in the product facts below, expose exactly:\n' +
  '    GET    /<entities>        → { "<entities>": [ … ] }\n' +
  '    POST   /<entities>        → the created row\n' +
  '    GET    /<entities>/:id    → one row\n' +
  '    PATCH  /<entities>/:id    → the updated row\n' +
  '    DELETE /<entities>/:id    → { "ok": true }\n' +
  '  `<entities>` is the entity name LOWERCASED and PLURALISED with a trailing "s" (a "book" ' +
  'is `/books`, a "reading list" is `/readinglists`). Every list response is an OBJECT keyed by ' +
  'that same plural name — never a bare array. Do not rename, prefix or version these paths.\n' +
  '- DO NOT INVENT PRODUCT CONTENT. Entity names, field names and every piece of seed/sample ' +
  'content come from the product facts below and from nothing else. If the facts do not name a ' +
  'specific item, the screen renders whatever the API returns and shows a real empty state — it ' +
  'does NOT hard-code an example. A title, name or record that only one half invented is the ' +
  'exact failure this contract exists to prevent.\n' +
  '- NO SECOND DATA LAYER. There is one backend and one database. Do not add framework-native ' +
  'API routes, a second ORM, a second `server/` folder, a local JSON/file store, AsyncStorage ' +
  'or an in-memory array as the home for anything that should persist.\n';

// DUAL, web half: this lane OWNS `server/` — it is staged into this workspace.
export const DUAL_WEB_BACKEND_PREAMBLE =
  DUAL_SHARED_API_CONTRACT +
  '\n--- Your half: the WEBSITE, and you OWN the shared backend ---\n' +
  '- The `server/` folder in THIS workspace is the shared backend, staged empty for you. Build ' +
  'it out: define the tables in server/src/db/schema.ts, add a REST route module per entity ' +
  'under server/src/routes/ and register each in server/src/index.ts, following the fixed ' +
  'convention above. Read server/AGENTS.md for its conventions. Do NOT run db:push yourself — ' +
  'the platform applies your schema at preview boot.\n' +
  '- SEED IT. On boot, insert the starting rows the product facts describe if the table is ' +
  'empty. The mobile half has no other way to see the same content you do — if the database is ' +
  'empty, the two halves show different things and the product is broken.\n' +
  '- The website reads and writes ONLY through that API. Its base URL is injected as ' +
  '`NEXT_PUBLIC_API_URL` — never hard-code a URL. Fetch through one small `lib/api.ts` helper ' +
  'that reads `process.env.NEXT_PUBLIC_API_URL`, and use it everywhere.\n' +
  '- If the product has accounts/sign-in, implement REAL auth on the server (users table + ' +
  '/auth/register + /auth/login, hashed passwords, a Bearer token) so the mobile half can sign ' +
  'in against the same accounts.\n' +
  '- When finished, build/typecheck the website AND run `npx tsc --noEmit` inside server/.\n';

// DUAL, mobile half: the server is in the OTHER lane's workspace. Consumer only.
export const DUAL_MOBILE_BACKEND_PREAMBLE =
  DUAL_SHARED_API_CONTRACT +
  '\n--- Your half: the MOBILE APP, a CLIENT of the shared backend ---\n' +
  '- THE BACKEND IS NOT IN THIS WORKSPACE and it is NOT yours to write. It lives in the ' +
  "website's workspace and the web agent is building it right now. Do NOT create a `server/` " +
  'folder here, do NOT define database tables, and do NOT install a database client — a second ' +
  'backend is the one thing that guarantees the two halves disagree.\n' +
  '- Reach it with `apiFetch` from `@/lib/api` (already wired in this template) — e.g. ' +
  "`const { items } = await apiFetch('/items')` and " +
  "`await apiFetch('/items', { method: 'POST', body: JSON.stringify({ title }) })`, using the " +
  'fixed paths above. The base URL is injected as `EXPO_PUBLIC_API_URL`; never hard-code one. ' +
  'Network calls WORK at runtime, in the preview and in the built app.\n' +
  '- NEVER keep data that should persist in React state, a local array, a constants file or ' +
  'AsyncStorage. Every screen that shows or edits data round-trips through the shared API, so ' +
  'the website and the app show the SAME rows.\n' +
  '- Write the screens defensively: the backend is being built concurrently, so handle loading, ' +
  'empty and error states properly rather than assuming a populated response.\n' +
  '- If the product has accounts/sign-in, call the shared /auth/login route and pass the token ' +
  'to `setAuthToken(token)` from `@/lib/api`.\n' +
  '- When finished, typecheck the app. Do not typecheck or modify anything outside this app.\n';

// Shared by both EXTEND variants: how to build the server half. Identical for
// pairings A and C — that is exactly what D1 buys us (one template, one path).
export const EXTEND_BACKEND_SERVER_RULES =
  '- The `server/` folder was JUST ADDED to this repo by the platform: an empty Fastify + ' +
  'TypeScript + Drizzle ORM + Postgres scaffold. Build it out — define tables in ' +
  'server/src/db/schema.ts, add REST route modules under server/src/routes/ and register each in ' +
  'server/src/index.ts. Read server/AGENTS.md for its conventions. Do NOT run db:push yourself — ' +
  'the platform applies your schema.\n' +
  '- Do NOT change the backend stack and do NOT add a second one: no framework-native API routes, ' +
  'no ORM swap, no extra server folder. `server/` is the backend for this product.\n' +
  '- Everything the product needs to remember lives in Postgres via Drizzle. If the product has ' +
  'accounts/sign-in, implement REAL auth on the server (users table + /auth/register + /auth/login, ' +
  'hashed passwords, a Bearer token), then call `setAuthToken(token)` in the client after login.\n';

// EXTEND, mobile source (pairing C): a cloned Expo repo whose data lives in local
// state. The work is HALF new server code, HALF rewiring screens that already exist.
export const EXTEND_MOBILE_BACKEND_PREAMBLE =
  '\n\n--- Build the API backend for THIS EXISTING APP ---\n' +
  'This workspace is the user\'s OWN Expo / React Native repository, cloned as-is. It is NOT our ' +
  'template: none of our helpers, aliases or env wiring exist here until you add them. Do NOT ' +
  'scaffold a new app, do NOT restructure the repo, and do NOT rewrite screens for style.\n' +
  EXTEND_BACKEND_SERVER_RULES +
  '- THEN REWIRE THE EXISTING SCREENS (this is required, not optional). Find where the app keeps ' +
  'data today — useState/useReducer arrays, Context stores, AsyncStorage, hard-coded sample/mock ' +
  'data — and replace it with real calls to the new API, keeping each screen\'s current props, ' +
  'component structure and styling. Reads become GETs; create/edit/delete become POST/PATCH/DELETE. ' +
  'Data that should persist must round-trip through the backend, not stay in memory.\n' +
  '- Follow the conventions THIS repo already uses (its own hooks, data layer, navigation and ' +
  'types) — with ONE exception: its LANGUAGE. Every file you create under `server/` is ' +
  'TypeScript (`.ts`) even if this repo is JavaScript. Do NOT add npm dependencies — the sandbox ' +
  'is offline, so use `fetch` through the client module below rather than a new HTTP or ' +
  'data-fetching library.\n' +
  '- When finished, typecheck the app AND run `npx tsc --noEmit` inside server/.\n';

// EXTEND, web source (pairing A): a cloned web repo (Next.js/Vite/…) whose pages
// render mock or local data. D1 puts the backend in `server/`, not in the repo's
// own framework routes.
export const EXTEND_WEB_BACKEND_PREAMBLE =
  '\n\n--- Build the API backend for THIS EXISTING FRONTEND ---\n' +
  'This workspace is the user\'s OWN web repository, cloned as-is. It is NOT our template: none of ' +
  'our helpers, aliases or env wiring exist here until you add them. Do NOT scaffold a new ' +
  'frontend, do NOT restructure the repo, and do NOT redesign pages.\n' +
  EXTEND_BACKEND_SERVER_RULES +
  '- THEN REWIRE THE EXISTING FRONTEND (this is required, not optional). Find where the pages get ' +
  'their data today — mock/fixture modules, hard-coded arrays, local component state, stubbed ' +
  'handlers — and replace it with real calls to the new API, keeping each page\'s current markup ' +
  'and styling. Forms must actually POST and persist.\n' +
  '- Follow the conventions THIS repo already uses (its own data-fetching idiom, state library ' +
  'and types) — with ONE exception: its LANGUAGE. Every file you create under `server/` is ' +
  'TypeScript (`.ts`) even if this repo is JavaScript. Do NOT add npm dependencies — the sandbox ' +
  'is offline, so use `fetch` through the client module below rather than a new HTTP or ' +
  'data-fetching library.\n' +
  '- When finished, build/typecheck the frontend AND run `npx tsc --noEmit` inside server/.\n';

/**
 * The companion-backend prompt block for a run, plus (extend only) the repo-relative
 * path of the committed client we injected — the greenfield preamble's `@/lib/api`
 * does not exist in a cloned repo, so the agent must be told where the real file is.
 */
export function companionBackendDirectives(
  mode: CompanionBackendMode,
  apiClientPath: string | null | undefined,
): string {
  if (mode === 'greenfield-mobile') return MOBILE_BACKEND_PREAMBLE;
  // DUAL: both halves get the SAME contract block; only the ownership half differs.
  if (mode === 'dual-web') return DUAL_WEB_BACKEND_PREAMBLE;
  if (mode === 'dual-mobile') return DUAL_MOBILE_BACKEND_PREAMBLE;
  const preamble = mode === 'extend-mobile' ? EXTEND_MOBILE_BACKEND_PREAMBLE : EXTEND_WEB_BACKEND_PREAMBLE;
  const client = apiClientPath
    ? `- THE API CLIENT IS AT \`${apiClientPath}\` — the platform just added it, with the live ` +
      'backend URL already baked in as its default. Import `apiFetch` / `setAuthToken` from THAT ' +
      'path (e.g. `const { items } = await apiFetch(\'/items\')`). Never hard-code a URL, and never ' +
      'import `@/lib/api` unless that is the path named here.\n'
    : // Staging the client failed — tell the agent to create one rather than let it
      // reach for helpers that do not exist.
      '- There is no API client in this repo yet: create a small `lib/api.ts` exporting `apiFetch` ' +
      'that reads its base URL from `process.env.NEXT_PUBLIC_API_URL ?? process.env.EXPO_PUBLIC_API_URL`, ' +
      'and import it everywhere instead of hard-coding a URL.\n';
  return preamble + client;
}
