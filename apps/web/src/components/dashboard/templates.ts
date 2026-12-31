/**
 * The six starter templates, as the create dialog presents them. (T105.)
 *
 * A COPY, and deliberately a small one. The authority is
 * `apps/api/src/services/workspace/template-catalog.ts` — it is what validates
 * the request, what decides `run_config`, and what the stage step reads — and
 * this package cannot import it: `apps/web` depends on `@vessel/contract` and
 * nothing else of the API's. What lives here is the presentation half (a title,
 * a sentence, which platform toggles are live), so a drift between the two
 * costs a stale card, never a bad workspace: a template id this file invented
 * would be refused by the route with `unknown_template`.
 *
 * The sentences say what the templates say of themselves — each restates the
 * stack line from the opening paragraph of that template's `AGENTS.md`, which
 * is the description the build agent is given of the workspace it is working
 * in. They name the same parts and claim nothing that line does not.
 */

export const TEMPLATE_IDS = [
  'web-blank',
  'web-dashboard',
  'web-crud-db',
  'web-experience',
  'mobile-expo',
  'mobile-backend',
] as const;

export type TemplateId = (typeof TEMPLATE_IDS)[number];

export type WorkspaceTarget = 'web' | 'mobile' | 'both';

export interface TemplateCard {
  id: TemplateId;
  label: string;
  description: string;
  /**
   * The targets this template can serve, and therefore the toggles the dialog
   * leaves enabled. `'both'` is on none of them: a web+mobile workspace is two
   * staged trees in one container and no single template produces one.
   */
  targets: readonly WorkspaceTarget[];
}

export const TEMPLATE_CARDS: readonly TemplateCard[] = [
  {
    id: 'web-blank',
    label: 'Blank web app',
    description:
      'A clean start for any web app, on Next.js 14 (App Router) with TypeScript, Tailwind and shadcn/ui.',
    targets: ['web'],
  },
  {
    id: 'web-dashboard',
    label: 'Dashboard',
    description:
      'The same Next.js app, pre-wired for data dashboards with recharts, date-fns, tables and stat cards.',
    targets: ['web'],
  },
  {
    id: 'web-crud-db',
    label: 'Web app with a database',
    description:
      'Next.js with a Postgres data layer wired up (Drizzle ORM + Neon) for persistent CRUD.',
    targets: ['web'],
  },
  {
    id: 'web-experience',
    label: 'Motion & 3D experience',
    description:
      'Next.js with a frozen motion, 3D and media library, for an art-directed site that moves.',
    targets: ['web'],
  },
  {
    id: 'mobile-expo',
    label: 'Mobile app',
    description:
      'Expo SDK 54 with expo-router and React Native, for iOS, Android and the web preview you see here.',
    targets: ['mobile'],
  },
  {
    id: 'mobile-backend',
    label: 'Mobile API backend',
    description:
      'The companion API server a React Native app calls, on Fastify with TypeScript, Drizzle and Neon.',
    targets: ['mobile'],
  },
];

export const TARGETS: readonly WorkspaceTarget[] = ['web', 'mobile', 'both'];

export const TARGET_LABELS: Record<WorkspaceTarget, string> = {
  web: 'Web',
  mobile: 'Mobile',
  both: 'Both',
};

/**
 * Why a target toggle is off, for the control's `title`. A disabled control with
 * no explanation reads as a bug in the page.
 */
export const BOTH_DISABLED_REASON =
  'A web + mobile workspace is two staged trees in one container. No single template produces one yet.';

export const cardFor = (id: TemplateId): TemplateCard =>
  TEMPLATE_CARDS.find((t) => t.id === id) ?? TEMPLATE_CARDS[0]!;
