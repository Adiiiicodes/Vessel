// ONE source of truth for primary navigation. Import it from <Header>, <Footer>,
// the mobile menu, AND app/sitemap.ts so a nav item and its route can never drift
// apart.
//
// RULE (no dead ends): only add an entry here once its page.tsx EXISTS and is
// complete. A nav label pointing at a route you haven't built is a dead end —
// build the route in the SAME change, or don't add the entry.
export const NAV = [{ href: '/', label: 'Home' }] as const;

export type NavItem = (typeof NAV)[number];
export type NavHref = NavItem['href'];
