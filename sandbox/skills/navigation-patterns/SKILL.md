---
name: navigation-patterns
description: Load when deciding how a multi-screen app is navigated — picking between a tab bar, sidebar, top nav, drawer, tabs, or breadcrumbs, and wiring it in the App Router or expo-router. Covers matching the pattern to the product's structure and platform, separating global from local and utility navigation, active-state design that is not colour-only, mobile thumb reach, and the navigation mistakes that make generated apps feel disorienting.
---

# Navigation Patterns

> Navigation decisions compound across every screen — get them right before you build the screens.
> Everything here is a **default for what the brief leaves open**. If the brief specifies the
> navigation or the page set, the brief wins.

## Choosing the pattern

| Situation | Pattern |
| --- | --- |
| Mobile, 3–5 primary destinations | **Tab bar** at the bottom |
| Desktop app, many destinations or nested structure | **Side navigation** |
| Marketing site, landing page, or docs | **Top nav bar** (4–7 links) |
| Deep content hierarchy | **Breadcrumbs** + a local sidebar |
| Parallel views of the same content | **Tabs** or a segmented control (2–4 items) |
| Occasional, non-primary access | **Utility nav** or an overflow menu |

More than ~7 top-level destinations means the information architecture is wrong. Group them before
adding another nav item.

## The three layers

**Global** — on every screen, gives access to top-level sections.

- *Tab bar* (mobile): 3–5 destinations, bottom of the screen, icon **plus** label, always visible.
- *Top nav bar* (web): horizontal links in the header; good for 4–7 destinations.
- *Sidebar* (desktop app): vertical, scales further, supports nesting and section grouping.
- *Hamburger / drawer*: hides navigation behind an icon and costs discoverability. Fine on mobile web,
  **wrong for primary navigation on desktop.**

**Local** — scoped to the current section: tabs between parallel views, a sub-sidebar for settings
categories or doc chapters, breadcrumbs showing the path from root.

**Utility** — high-reach, low-frequency: account, notifications, search, help. Visually separate from
primary nav (typically top-right on desktop). It must not compete with primary nav for attention.

Keep the layers in **separate visual components**. Mixing global and local navigation into one bar is
the fastest way to make an app feel confusing.

## Wiring it in these templates

**Web (Next.js App Router).**

- Navigate with `<Link href="...">` from `next/link` — never a bare `<a>` for internal routes; it
  triggers a full page reload and loses client state.
- Put persistent navigation in a **layout** (`app/layout.tsx`, or a nested `app/<section>/layout.tsx`),
  not in every page. Nested layouts are exactly how local navigation should be expressed.
- Derive the active state from `usePathname()` in a small `'use client'` nav component; keep the
  layout itself a Server Component.

**Mobile (`mobile-expo`, expo-router ~6).**

- The template starts with a `<Stack>` in `app/_layout.tsx`. That is correct for a linear,
  push/pop app.
- For a tab bar, add a route group with its own layout — `app/(tabs)/_layout.tsx` exporting `<Tabs>`
  from `expo-router`, with each tab as a file inside `app/(tabs)/`. Nesting layouts is how expo-router
  composes navigators; don't try to hand-roll a tab bar.
- Style it from `@/lib/theme` so it matches the rest of the app.
- Respect safe areas — the tab bar sits above the home indicator (34pt); use
  `react-native-safe-area-context` rather than hardcoding insets.

## Active states

Every navigation item needs a clear selected state, and it must survive:

default · **active** · hover (web) · **focus-visible** (web — a visible ring) · pressed (mobile) ·
disabled · with a notification badge.

> [!important]
> The active state must be distinguishable by **more than colour** — add weight, an underline, a
> filled icon variant, or an indicator bar. Colour-only active states fail WCAG and are invisible to a
> large share of users.

Mark the current page programmatically too: `aria-current="page"` on the active link.

## Principles

- **Orientation** — the user should always know where they are: active state, page title, breadcrumb.
- **Wayfinding** — a label should let the user predict where it goes *before* clicking.
- **Reachability** — on mobile, primary destinations belong in thumb reach at the bottom of the
  screen, not in a top bar.
- **Consistency** — navigation structure and placement must not change between screens. Nothing
  disorients faster than a nav that moves.
- **Scent** — labels must describe destinations in the user's words, not internal product names.

## Accessibility

- Wrap primary navigation in `<nav>` (mobile: an appropriate `accessibilityRole`), and give a second
  nav landmark an `aria-label` so they are distinguishable.
- Provide a **skip link** to main content on web — the first focusable element on the page.
- Full keyboard operability, with focus order matching visual order.
- Touch targets ≥ 44px.
- If navigation collapses into a drawer, the toggle needs `aria-expanded` and focus must move into the
  drawer when it opens and back to the toggle when it closes.

## Common mistakes

- A hamburger menu hiding primary navigation on desktop.
- Global and local navigation mixed into one visual component.
- Active states that differ between sections, or that rely on colour alone.
- Labels using internal jargon the user has never seen.
- More than 7 top-level destinations — fix the IA instead of adding another item.
- Nav rebuilt per page instead of living in a layout, so it drifts out of sync.
- A bare `<a>` for an internal route.

## Related

- `ui-ux-design` — layout, hierarchy, and the accessibility bar; takes precedence.
- `nextjs-app-router` — layouts, route groups, and `Link` mechanics.
- `expo-react-native` — expo-router navigators, safe areas, and platform idioms.
- `search-ux` — search is often the real primary navigation, especially on mobile.
- `ui-states-and-feedback` — route-level loading and error states.
