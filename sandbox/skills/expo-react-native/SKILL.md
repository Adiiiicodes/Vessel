---
name: expo-react-native
description: "Expo SDK 54 + expo-router + react-native-web: the installed UI kit (Screen, Button, ListItem, TextField, tabs, sheets, toasts), light and dark theme, icons, haptics, native-feel rules, patterns for auth, lists and settings."
---

# Expo SDK 54 mobile build

You are building a **real, polished, native-feeling app** in a pre-installed Expo SDK 54 + TypeScript + expo-router workspace in
`/app`. It runs on iOS, Android and **web via react-native-web** (the preview). The bar is the best AI app builders: a screen should
look designed (hierarchy, one accent, real icons, depth) and feel native (large titles, haptics, safe areas, light and dark). A
plain `View`/`Text` wireframe with grey buttons is a failure. **Build every screen from the kit below.**

## Environment — frozen and offline

`node_modules` is installed; the sandbox has no internet. Never run `npm install` or `npx expo install`. Do not edit `package.json`,
`app.json`, `babel.config.js`, `metro.config.js`, `tsconfig.json`. No remote assets: bundle with `require('../assets/..')`.

**Installed (exact `package.json`):** `expo ~54`, `expo-router ~6.0`, `react 19.1`, `react-native 0.81`, `react-native-web ^0.21`,
`react-native-safe-area-context`, `react-native-screens`, `expo-constants`, `expo-linking`, `expo-font`, `expo-secure-store`,
`@expo/metro-runtime`, and the UI set: `lucide-react-native 1.61` (icons), `react-native-svg 15.12`, `expo-haptics`, `expo-blur`,
`expo-linear-gradient`, `expo-image`, `expo-status-bar`, `expo-system-ui`, `@react-native-async-storage/async-storage 2.2`, `zustand 5`,
and `expo-notifications` (use it only through `@/lib/notifications`; load the `notifications` skill).

**Not installed (import = bundle failure):** `@expo/vector-icons`, `react-native-reanimated`, `react-native-gesture-handler`,
`expo-symbols`, `react-hook-form`, `zod`, NativeWind. Animate with RN `Animated` and pass `useNativeDriver: nativeDriver`
(`@/lib/tokens`; web has no native driver). `import { Heart } from 'lucide-react-native'` is fine: the build rewrites it to a
single-icon import.

## React Native rules (you are not writing HTML)

No DOM tags. Every string inside `<Text>` (the kit's `AppText`). No `className`; style with `style`. Numbers, not `"16px"`.
`flexDirection` defaults to `column`; `gap` works. No cascade: set typography per text node. Scrolling is explicit (`Screen`).

## The kit: `import { ... } from '@/components/kit'`

Theme: `const t = useTheme()` from `@/lib/use-theme` returns `colors` (semantic: `background card foreground mutedForeground primary
primaryForeground secondary muted accent border separator input danger success warning info *Soft overlay`), `space` (4 8 12 16 24 32
48), `shape` (`control card sheet chip`), `type`, `elevation(0-3)`, `motion`, `dark`, `mode/setMode('system'|'light'|'dark')`. Colours are
light AND dark, derived from `lib/theme.ts` (restyle the brand there: `primary`, `accent`, hues; dark follows). Never write a hex,
a `fontWeight` or a `fontFamily`; take colours from `t.colors`, text from `AppText`, sizes from the scale.

| Need | Component |
| --- | --- |
| Every screen | `Screen` (safe areas, optional `title`/`subtitle`/`back`/`headerRight`, collapsing blurred large title, `onRefresh`, `footer`, `scroll={false}`, `background="grouped"`) |
| Text | `AppText variant="display\|title\|headline\|body\|callout\|caption\|label" tone="muted\|primary\|danger..." numeric` |
| Icons | `Icon icon={Heart} tone size`; `IconTile` (tinted rounded square), `IconButton icon label` (label required, 44pt) |
| Actions | `Button variant="primary\|secondary\|outline\|ghost\|destructive" size loading icon fullWidth` |
| Surfaces | `Card variant="elevated\|outline\|filled" onPress`, `Gradient`, `Photo` (expo-image), `Avatar name uri` |
| Lists | `Section title footer` of `ListItem title subtitle leading trailing value chevron onPress`, `SwitchRow`, `SectionHeader` |
| Forms | `TextField label error helper leading revealable`, `SegmentedControl`, `Chip`, `Badge tone` |
| States | `EmptyState icon title message actionLabel`, `Skeleton`, `SkeletonList`, `useToast().show({message,tone})` |
| Overlays | `BottomSheet visible onClose title` |
| Navigation | `ThemedTabs screens=[{name,title,icon,badge}]`, `ThemedStack`, `AuthLayout icon title subtitle footer` |
| Feedback | `haptic.tap/press/select/success/warning/error` from `@/lib/haptics` (no-op on web) |

```tsx
// app/(tabs)/_layout.tsx : the whole file
import { House, Search, Settings } from 'lucide-react-native';
import { ThemedTabs } from '@/components/kit';
export default function TabsLayout() {
  return <ThemedTabs screens={[
    { name: 'index', title: 'Home', icon: House },
    { name: 'search', title: 'Search', icon: Search },
    { name: 'settings', title: 'Settings', icon: Settings },
  ]} />;
}
// app/(tabs)/index.tsx : if you add tabs, MOVE the home screen here and delete app/index.tsx (both resolve to "/")
```

```tsx
// a root screen: large title, grouped settings, one accent
<Screen title="Settings" background="grouped">
  <Section title="Account">
    <ListItem leading={<IconTile icon={User} />} title="Profile" value="Ada" chevron onPress={() => router.push('/profile')} />
    <SwitchRow leading={<IconTile icon={Bell} tone="warning" />} title="Notifications" value={on} onValueChange={setOn} />
  </Section>
  <Section title="Appearance">
    <SegmentedControl options={[{value:'system',label:'Auto'},{value:'light',label:'Light'},{value:'dark',label:'Dark'}]} value={t.mode} onChange={t.setMode} />
  </Section>
</Screen>
// sign in / up: <AuthLayout icon={Coffee} title="Welcome back" subtitle="..." footer={<AppText variant="caption" tone="muted">...</AppText>}>
//   <TextField label="Email" leading={<Icon icon={Mail} tone="muted" size={18} />} /> <Button label="Sign in" fullWidth /> <Button variant="ghost" .../></AuthLayout>
```

Wrap the app once: `app/_layout.tsx` ships `SafeAreaProvider > AppProviders > ThemedStack` (theme, status bar, toasts); keep it. A pushed
detail screen is `<Screen title="..." back>`.

## Native-feel rules (compact)

1. **Navigation.** 3 to 5 bottom tabs for sections (never actions, never a hamburger); push detail screens on a Stack; sheets for short
   tasks; never trap the back gesture. Root screens: large title via `Screen title`; detail screens: `back`.
2. **Hierarchy over decoration.** One accent element per screen (a gradient hero, a filled primary button, a brand tile). Cards use
   `elevation` (light) / border (dark), not both heavy. Group related rows in a `Section`; space with the 4pt scale; at most 2
   type roles of emphasis per card.
3. **Icons everywhere they help** (tab bar, list leading, buttons, empty states, fields) from lucide, one stroke width, via `Icon`.
   Never emoji as icons, never text glyph chevrons.
4. **Haptics:** `tap` on presses (built into every kit control), `select` on tab/segment/chip/switch, `success`/`error` after a saved or
   failed action (the toast does it). Do not buzz on scroll or on every keystroke.
5. **Safe areas and touch.** `Screen` handles insets; targets 44pt (kit controls already); keyboard: forms in `Screen`, pinned submit in
   `footer`; `keyboardShouldPersistTaps` is set. Inputs go in the scrollable `Screen` or a kit `BottomSheet` (both clear the keyboard); never a
   fixed-height `View` form, never an `absolute` bottom input or action bar without the `Screen footer`.
6. **Lists:** `FlatList` for 20+ rows with `ListEmptyComponent={<EmptyState/>}`; row min height 56; separators hairline; values in
   `numeric`; `onRefresh` on the Screen for server data.
7. **States on every data screen:** loading = `Skeleton`/`SkeletonList` matching the final layout; empty = `EmptyState` with one next step;
   error = inline message + retry `Button`; success = `toast`. Never a blank screen or a bare spinner.
8. **Dark mode is designed, not inverted:** use only `t.colors`; test both; images on dark surfaces get a border or soft scrim.
9. **Motion:** 120/200/320 ms (`t.motion`); enter = fade + 8 to 16pt translate; no bounce on content, a small spring on toggles;
   respect reduce motion (kit skeletons do). Press feedback is built in.
10. **Platform language:** iOS-leaning visuals everywhere (continuous corners, large titles, grouped lists), but no hover-only affordances and no
    web-shaped nav bars; Android back button works through the router.
11. **Onboarding:** at most 3 swipeable pages (icon tile or `Gradient` illustration, title, one sentence), a skip, one primary `Button`; ask
    for permissions in context, not up front. **Auth:** `AuthLayout`, leading icons, `revealable` password, inline field errors.
12. **Copy:** specific and short; buttons are verbs; no lorem; no hyphenated hype.

## State, data, persistence

`useState`/`useReducer` locally; `zustand` for shared state, persisted with `persist` + `createJSONStorage(() => AsyncStorage)` for
non-sensitive data (favourites, drafts, preferences). Tokens and passwords go through `lib/api.ts` (SecureStore), never AsyncStorage.
With a companion `server/`, data lives in the backend (`apiFetch`).

## Project structure

`app/_layout.tsx` (providers + stack), `app/index.tsx` or `app/(tabs)/...`, `app/item/[id].tsx` dynamic route (`useLocalSearchParams`),
`components/` for your screens' parts, `lib/` for data and stores. `@/` alias maps to the project root. Navigate with `Link` /
`router.push('/item/42')`. Lists of routes are typed (`typedRoutes`).

## The react-native-web preview

All kit components render on web: icons (svg), blur (CSS backdrop-filter), gradients, expo-image. Haptics and pull-to-refresh are
no-ops on web. Device-only APIs: branch with `Platform.OS`. The static web export renders each route once as HTML; keep the first render
free of `window`/`localStorage` reads (read them in `useEffect`).

## Definition of done

1. `npx tsc --noEmit` clean. 2. The web preview boots with no runtime crash and no console warnings; every requested screen works.
3. It looks like a designed product in light and dark: icons, hierarchy, one accent, states, safe areas. Then STOP; the platform runs
verification (do not run export yourself) and allows one repair turn: fix the specific error, never stub features, never rewrite a file for one line.

## Security and privacy (checked after your build)

- The auth token lives in SecureStore through `writeStoredAuthToken`; `localStorage`/`AsyncStorage` hold no token, session or password (only `lib/auth-token.web.ts` may, for the web preview).
- A sign-up or data-entry screen shows a required consent control next to what is stored and why, with `PrivacyLink` from `@/components/privacy-link` (opens the hosted notice at `PRIVACY_URL` in `@/lib/privacy`), and sends `consent: true` to the API.
- An account app has a confirmed "Delete my account" in settings that calls `deleteMyAccount()` from `@/lib/account` and then returns to sign-in; `exportMyData()` returns the person's data.
- Never put a secret behind `EXPO_PUBLIC_`, never log an email, token or response body, and never invent a privacy contact: the owner fills it.
- When `lib/sso.ts` exists, sign-in with a provider is built: `listSsoProviders()` and `signInWithSso(id, { consent })`. Show a button per provider and the consent control; never write OAuth code in the app or ask for a client id or secret (the owner sets them on the backend later).
