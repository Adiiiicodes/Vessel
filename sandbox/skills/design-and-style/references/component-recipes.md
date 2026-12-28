# Recipes for primitives beyond the shipped kit

Every web template vendors a **polished primitive kit** in `components/ui/` (no Radix, no network): `button`, `card`,
`badge`, `input`, `textarea`, `label`, `select` (native), `checkbox`, `switch`, `tabs`, `dialog` (native `<dialog>`),
`sheet`, `tooltip`, `toast`, `avatar`, `alert`, `empty-state`, `skeleton`, `separator`, `table`, `site-header`,
`media` (`MediaFrame`, `AspectImage`). **Use them; list `components/ui/` before writing any primitive.** Look changes are
new `cva` variants in the kit file, never inline overrides. Below are only the primitives the kit does NOT have; build them
by hand in the same conventions: `cva` variants, `cn()` from `@/lib/utils`, `React.forwardRef`,
`focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2`, semantic tokens only (Tailwind v3).

---

## Accordion

Use `<details>`/`<summary>` — keyboard, `Enter`/`Space` and screen-reader semantics are built in.

```tsx
<details className="group border-b border-border">
  <summary className="flex cursor-pointer list-none items-center justify-between py-4 text-base font-medium
                      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    How does billing work?
    <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" aria-hidden />
  </summary>
  <div className="pb-4 text-sm leading-6 text-muted-foreground">…</div>
</details>
```
`list-none` removes the default marker (plus `[&::-webkit-details-marker]:hidden` for older WebKit).
Height cannot be transitioned on `<details>` — animate the chevron and the content's opacity instead.

---

## Pagination

```tsx
<nav aria-label="Pagination" className="flex items-center justify-between border-t border-border pt-4">
  <p className="text-sm text-muted-foreground">
    Showing <span className="font-medium tabular-nums">{from}</span>–
    <span className="font-medium tabular-nums">{to}</span> of{' '}
    <span className="font-medium tabular-nums">{total}</span>
  </p>
  <div className="flex gap-2">
    <Button variant="outline" size="sm" disabled={page === 1} onClick={prev}>Previous</Button>
    <Button variant="outline" size="sm" disabled={page === pages} onClick={next}>Next</Button>
  </div>
</nav>
```
Always state the range and total — "Next" with no context is disorienting. Mark the current page with
`aria-current="page"` if you render numbered links.

---

## React Native equivalents

Mobile ships a kit: use it instead of rebuilding these (`import { ... } from '@/components/kit'`). `react-native-reanimated` and
gesture-handler are NOT installed; `lucide-react-native`, `react-native-svg`, `expo-haptics`, `expo-blur`, `expo-linear-gradient` and
`expo-image` ARE.

- **Skeleton** — `Skeleton` / `SkeletonList` (pulsing, reduce-motion aware).
- **Badge / Chip** — `Badge tone=...` (read-only status pill), `Chip` (tappable filter).
- **Modal** — `BottomSheet` for a short task; RN `<Modal>` only for a custom full-screen overlay.
- **Switch** — `SwitchRow` (the whole row toggles, with a haptic); RN `<Switch />` if you need it bare.
- **Tabs** — `ThemedTabs` for navigation; `SegmentedControl` for in-screen switching.
- **Toast** — `useToast().show({ message, tone })` (announced to screen readers, haptic included).
- **Icons** — `Icon icon={Heart}` / `IconTile` from lucide; one stroke width; never emoji or glyph chevrons.
