// The six starter templates, as a workspace KIND. (T105.)
//
// WHY A CATALOGUE AND NOT A STRING. `stageStarterTemplate` already resolves a
// template name — from motion level, database need and admin panel — and that
// rule is right for a GENERATION, where nobody chose a template and the
// composer's answers are all we have. It is the wrong rule for an IDE, where
// the user picked one off a card. So this module is the other direction: a
// name the caller supplies, validated against the six that are actually baked
// into the sandbox image (`sandbox/base/Dockerfile` installs one node_modules
// per directory under `sandbox/templates/`), carrying the facts the workspace
// row needs to record about it.
//
// `workspaces.template` is deliberately free text and NOT a CHECK
// (docs/specs/workspaces-threads-runs.md §1.1) so a new starter template does
// not need a migration. That makes THIS the only gate: a name that is not here
// is rejected at the route, because the alternative is a workspace row naming a
// template directory that does not exist and a stage step that silently copies
// nothing.
//
// `runConfig` is the `{devCommand, ports}` object the same spec pins with a
// database-level shape CHECK. `port` is the CONTAINER-INTERNAL port — per
// ADR-0001 nothing is published to the host, so it is the only kind that
// exists — and `visibility` is an authorization input, which is why every entry
// here is `private`: the preview proxy demands a signed preview token for a
// private lane, and that is the behaviour every workspace has had since T045.

/** The templates a workspace can be created from. */
export const TEMPLATE_IDS = [
  'web-blank',
  'web-dashboard',
  'web-crud-db',
  'web-experience',
  'mobile-expo',
  'mobile-backend',
] as const;

export type TemplateId = (typeof TEMPLATE_IDS)[number];

/** What the caller asked the workspace to target. */
export type WorkspaceTarget = 'web' | 'mobile' | 'both';

/** One declared port on a workspace, as `workspaces.run_config.ports` stores it. */
export interface RunConfigPort {
  name: string;
  /** Container-internal. See the header. */
  port: number;
  visibility: 'private' | 'team' | 'public';
}

/** `workspaces.run_config`. The shape the migration's CHECK enforces. */
export interface RunConfig {
  devCommand: string | null;
  ports: RunConfigPort[];
}

export interface TemplateSpec {
  id: TemplateId;
  /** Card title in the create dialog. */
  label: string;
  /**
   * One line, taken from the template's own `AGENTS.md` opening paragraph —
   * the description of the stack the agent is told it is working in, which is
   * the same thing a user picking a card needs to know.
   */
  description: string;
  /**
   * Which staging LANE this template belongs to. It is `stageStarterTemplate`'s
   * `engine` argument, and it is what makes the log line and the `.vessel-motion`
   * marker describe the workspace that was actually staged.
   */
  lane: 'web' | 'mobile';
  /**
   * The `target`s this template can honestly serve, and therefore the ones the
   * dialog enables. `'both'` appears on none of them on purpose: a dual
   * web+mobile workspace is TWO staged trees in one container
   * (`/app/website` + `/app/mobile-app`, see `finalize.ts`), which no single
   * template produces. Accepting `'both'` here would record an `engine` the
   * workspace does not have.
   */
  targets: readonly WorkspaceTarget[];
  /**
   * This template ships a Drizzle schema, so `provisionAppDatabase` will try to
   * reach Neon for it. Read by the create route to decide whether "no database"
   * is a fact worth reporting or simply not applicable.
   */
  needsDatabase: boolean;
  runConfig: RunConfig;
}

/** The web lane's one published port, private like every preview lane. */
const webPorts = (name: string): RunConfigPort[] => [
  { name, port: 3000, visibility: 'private' },
];

export const TEMPLATES: Readonly<Record<TemplateId, TemplateSpec>> = {
  'web-blank': {
    id: 'web-blank',
    label: 'Blank web app',
    description:
      'Next.js 14 (App Router) + TypeScript + Tailwind + shadcn/ui — a clean start for any web app.',
    lane: 'web',
    targets: ['web'],
    needsDatabase: false,
    runConfig: { devCommand: 'npm run dev', ports: webPorts('web') },
  },
  'web-dashboard': {
    id: 'web-dashboard',
    label: 'Dashboard',
    description:
      'The same Next.js app pre-wired for data dashboards — recharts, date-fns, tables and stat cards.',
    lane: 'web',
    targets: ['web'],
    needsDatabase: false,
    runConfig: { devCommand: 'npm run dev', ports: webPorts('web') },
  },
  'web-crud-db': {
    id: 'web-crud-db',
    label: 'Web app with a database',
    description:
      'Next.js with a Postgres data layer wired up (Drizzle ORM + Neon) for real persistent CRUD.',
    lane: 'web',
    targets: ['web'],
    needsDatabase: true,
    runConfig: { devCommand: 'npm run dev', ports: webPorts('web') },
  },
  'web-experience': {
    id: 'web-experience',
    label: 'Motion & 3D experience',
    description:
      'Next.js shipping a frozen motion, 3D and media library — for an art-directed site that moves.',
    lane: 'web',
    targets: ['web'],
    needsDatabase: false,
    runConfig: { devCommand: 'npm run dev', ports: webPorts('web') },
  },
  'mobile-expo': {
    id: 'mobile-expo',
    label: 'Mobile app',
    description:
      'Expo SDK 54 (managed) + expo-router + React Native — iOS, Android, and the web preview you see here.',
    lane: 'mobile',
    targets: ['mobile'],
    needsDatabase: false,
    // NOT `npm run web`. `bootPreviewBestEffort` launches Expo itself
    // (`npx expo start --web --port 3000`, boot.ts) because `npm start` binds
    // Metro on 8081 with no browsable page on the one published port. This
    // records the command that actually runs.
    runConfig: {
      devCommand: 'npx expo start --web --port 3000',
      ports: webPorts('web'),
    },
  },
  'mobile-backend': {
    id: 'mobile-backend',
    label: 'Mobile API backend',
    description:
      'Fastify + TypeScript + Drizzle + Neon — the companion API server a React Native app calls.',
    lane: 'mobile',
    targets: ['mobile'],
    needsDatabase: true,
    // The template binds `process.env.PORT ?? 5000`, and
    // `pinDevServerToInternalPort` prefixes every npm strategy with
    // `PORT=3000`, so standalone it answers on the container's one published
    // port. At GENERATION time the same template is staged at `<app>/server`
    // and boots on :5000 behind the `api-<workspaceId>` lane instead; that is a
    // different call site, not a different template.
    runConfig: { devCommand: 'npm run dev', ports: webPorts('api') },
  },
};

export function isTemplateId(value: unknown): value is TemplateId {
  return typeof value === 'string' && (TEMPLATE_IDS as readonly string[]).includes(value);
}

/**
 * The `workspaces.engine` value a template produces. `engine` is CHECK'd to
 * `('web','mobile','both')` since migration 0023 of the source; a template
 * always has exactly one lane, so this never yields `'both'`.
 */
export function engineForTemplate(id: TemplateId): 'web' | 'mobile' {
  return TEMPLATES[id].lane;
}

// ── The brief heuristic ──────────────────────────────────────────────────────
//
// ONE FUNCTION, so the rule has one definition and a test can hold it. It is
// deliberately a keyword match and not a model call: a create request that has
// to wait on an LLM before it can claim a container is a create request that
// fails when the model is down, and the FIRST RUN — which does have a model
// behind it — can move the workspace to a different shape if it disagrees.
//
// PLATFORM FIRST, then motion, then data. The spec for this task lists motion
// before mobile; the order here is deliberate and the reason is that platform
// is the one axis the other two cannot override. "A 3D product viewer as an
// iPhone app" is a mobile app whatever else it says — `web-experience` is a
// Next.js tree and would give it a website. Motion and database, by contrast,
// are both properties OF a web build, so between those two the spec's order
// stands: `web-experience` has gsap/three and `web-crud-db` does not, and a
// brief that asks for both gets the motion tier (which is also
// `runStagePhase`'s own precedence for a non-admin build).
//
// `web-dashboard` is reachable only by picking its card. It is a decoration of
// `web-blank` — the same Next tree plus recharts — and every keyword that would
// select it ("dashboard", "analytics", "admin") is a keyword that means a
// DATABASE far more often than it means a chart library, which is why "admin
// panel" routes to `web-crud-db` in `runStagePhase` too.

const MOBILE_WORDS = [
  'mobile',
  'app store',
  'app-store',
  'appstore',
  'play store',
  'play-store',
  'ios',
  'iphone',
  'ipad',
  'android',
  'react native',
  'react-native',
  'expo',
  'native app',
  'phone app',
];

const MOTION_WORDS = [
  '3d',
  'three.js',
  'threejs',
  'webgl',
  'shader',
  'motion',
  'animated',
  'animation',
  'parallax',
  'scrollytelling',
  'immersive',
  'cinematic',
  'award-winning',
  'awwwards',
  'particle',
];

const DATA_WORDS = [
  'crud',
  'database',
  'postgres',
  'sql',
  'admin panel',
  'admin dashboard',
  'inventory',
  'records',
  'persist',
  'sign up',
  'sign-up',
  'signup',
  'login',
  'accounts',
  'booking',
  'orders',
  'catalog',
  'catalogue',
  'cms',
  'blog',
  'comments',
  'todo',
  'to-do',
  'task list',
  // THE SECOND HALF, and it is here because the first live brief needed it.
  // "a recipe box where I can save recipes, tag them and search by ingredient"
  // matched none of the words above and fell through to `web-blank` — a
  // template that can NEVER acquire a database afterwards, because the sandbox
  // has no internet and `node_modules` is frozen at image build time. A brief
  // that says it wants to keep something is a brief that wants a data layer,
  // and these are the ordinary ways of saying so.
  'save',
  'saved',
  'saves',
  'store',
  'stored',
  'collection',
  'library',
  'tracker',
  'entries',
  'submissions',
  'profiles',
  'search by',
];

/**
 * Does the haystack contain the needle as a WORD rather than as a substring?
 *
 * `includes` alone is wrong in both directions here and the failures are not
 * hypothetical: `'ios'` matches "kiosk" and "studios", `'3d'` matches "h3d1",
 * and a brief for "a portfolio for a studio" would have been routed to a mobile
 * app. Multi-word needles ("app store") keep working because the boundary test
 * only looks at the character on each side of the match.
 */
function containsWord(haystack: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return false;
    const before = at === 0 ? ' ' : haystack[at - 1]!;
    const afterAt = at + needle.length;
    const after = afterAt >= haystack.length ? ' ' : haystack[afterAt]!;
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    from = at + 1;
  }
}

const matchesAny = (text: string, words: readonly string[]): boolean =>
  words.some((w) => containsWord(text, w));

export interface BriefRouting {
  template: TemplateId;
  /** Which rule fired. Logged, and returned so a caller can explain the choice. */
  reason: 'target' | 'mobile-words' | 'motion-words' | 'data-words' | 'data-words-no-db' | 'default';
}

/**
 * Choose the template a free-text brief should start from.
 *
 * `target` is the user's explicit answer to the one question the keywords are
 * guessing at, so it wins outright when it is given.
 */
export function routeBrief(
  brief: string,
  target?: WorkspaceTarget,
  opts: { databaseAvailable?: boolean } = {},
): BriefRouting {
  if (target === 'mobile' || target === 'both') {
    return { template: 'mobile-expo', reason: 'target' };
  }

  const text = brief.toLowerCase();

  // `target === 'web'` is an explicit "not a mobile app", so the mobile words
  // are not consulted at all — otherwise "a web dashboard for our iOS team"
  // would ship an Expo app to somebody who said `web`.
  if (target !== 'web' && matchesAny(text, MOBILE_WORDS)) {
    return { template: 'mobile-expo', reason: 'mobile-words' };
  }
  if (matchesAny(text, MOTION_WORDS)) {
    return { template: 'web-experience', reason: 'motion-words' };
  }
  if (matchesAny(text, DATA_WORDS)) {
    // No Neon on this deployment ⇒ web-crud-db's `getDb` throws on every save,
    // so a data brief starts from web-blank and the agent picks its own storage.
    if (opts.databaseAvailable === false) return { template: 'web-blank', reason: 'data-words-no-db' };
    return { template: 'web-crud-db', reason: 'data-words' };
  }
  return { template: 'web-blank', reason: 'default' };
}

/** `routeBrief`, when only the answer is wanted. */
export const pickTemplateForBrief = (
  brief: string,
  target?: WorkspaceTarget,
): TemplateId => routeBrief(brief, target).template;

/**
 * A workspace title derived from a brief, for the row and the thread.
 *
 * The first clause, capped. A brief is a paragraph and `workspaces.title` is
 * what the dashboard card renders — truncating at a word boundary is the
 * difference between "Recipe box for a" and "Recipe box".
 */
export function titleFromBrief(brief: string, max = 60): string {
  const firstClause = brief.trim().split(/[.\n!?]/)[0]?.trim() ?? '';
  const source = firstClause || brief.trim();
  if (!source) return 'New workspace';
  if (source.length <= max) return source;
  const cut = source.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 20 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

/**
 * Whether Neon can hand out a real database. Mirrors NeonClient.provisionForApp: without a key and a
 * project or org it returns a stub DSN. No config at all (tests building a bare app) ⇒ undefined, which
 * WorkspaceService treats as available, keeping the old routing.
 */
export function neonConfigured(
  neon: { apiKey: string; projectId: string; orgId: string } | undefined,
): boolean | undefined {
  if (!neon) return undefined;
  return neon.apiKey.length > 0 && (neon.projectId.length > 0 || neon.orgId.length > 0);
}
