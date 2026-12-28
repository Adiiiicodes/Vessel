// A valid web plan with three page units, for the plan and fork tests. `mutate` edits a deep copy.
import type { WorkPlan } from '../schema.js';

export function webPlan(mutate?: (plan: WorkPlan) => void): WorkPlan {
  const plan: WorkPlan = {
    version: 1,
    lane: 'web',
    summary: ['A bakery site', 'Home, menu, contact'],
    design: { direction: 'warm and rustic', tokensFile: 'app/globals.css', designDoc: 'DESIGN.md' },
    foundation: {
      owns: ['app/layout.tsx', 'app/globals.css', 'components/nav.tsx', 'package.json'],
      tasks: ['tokens', 'layout', 'nav'],
      sharedComponents: [{ file: 'components/nav.tsx', exports: ['Nav'] }],
      deps: [],
    },
    units: [
      {
        id: 'home',
        title: 'Home page',
        kind: 'page',
        route: '/',
        owns: ['app/page.tsx', 'components/units/home/**'],
        reads: [],
        brief: 'Hero, three featured breads, a call to action.',
        estOutputTokens: 4000,
        probes: [
          { kind: 'file', path: 'app/page.tsx', minBytes: 20 },
          { kind: 'no-stub', file: 'app/page.tsx' },
          { kind: 'route', path: '/' },
        ],
      },
      {
        id: 'menu',
        title: 'Menu page',
        kind: 'page',
        route: '/menu',
        owns: ['app/menu/page.tsx', 'components/units/menu/**'],
        reads: [],
        brief: 'Full menu with prices.',
        estOutputTokens: 5000,
        probes: [{ kind: 'text', file: 'app/menu/page.tsx', includes: 'Sourdough' }],
      },
      {
        id: 'contact',
        title: 'Contact page',
        kind: 'page',
        route: '/contact',
        owns: ['app/contact/page.tsx'],
        reads: [],
        brief: 'Address, hours and a contact form.',
        estOutputTokens: 3500,
        probes: [{ kind: 'export', file: 'app/contact/page.tsx', symbol: 'default' }],
      },
    ],
    integration: { owns: ['app/sitemap.ts'], checks: [] },
  };
  mutate?.(plan);
  return plan;
}
