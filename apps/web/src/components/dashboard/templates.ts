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
 * The sentences are the templates' own — each is the stack line from the
 * opening paragraph of that template's `AGENTS.md`, which is the description
 * the build agent is given of the workspace it is working in.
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
      'Next.js 14 (App Router) + TypeScript + Tailwind + shadcn/ui — a clean start for any web app.',
    targets: ['web'],
  },
  {
    id: 'web-dashboard',
    label: 'Dashboard',
    description:
      'The same Next.js app pre-wired for data dashboards — recharts, date-fns, tables and stat cards.',
    targets: ['web'],
  },
  {
    id: 'web-crud-db',
    label: 'Web app with a database',
    description:
      'Next.js with a Postgres data layer wired up (Drizzle ORM + Neon) for real persistent CRUD.',
    targets: ['web'],
  },
  {
    id: 'web-experience',
    label: 'Motion & 3D experience',
    description:
      'Next.js shipping a frozen motion, 3D and media library — for an art-directed site that moves.',
    targets: ['web'],
  },
  {
    id: 'mobile-expo',
    label: 'Mobile app',
    description:
      'Expo SDK 54 + expo-router + React Native — iOS, Android, and the web preview you see here.',
    targets: ['mobile'],
  },
  {
    id: 'mobile-backend',
    label: 'Mobile API backend',
    description:
      'Fastify + TypeScript + Drizzle + Neon — the companion API server a React Native app calls.',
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
