---
name: expo-react-native
description: Expo SDK 54 managed + expo-router + react-native-web: screen/navigation/store/theme patterns, StyleSheet, the react-native-web preview, offline conventions.
---

# Expo SDK 54 mobile build — conventions

You are building a **real, polished, cross-platform mobile app** in a **pre-installed Expo SDK 54
(managed) + TypeScript + expo-router** workspace that already lives in `/app`. It runs on iOS,
Android, and **web via react-native-web** — the preview you see is the web target. Build exactly
what the user asks by editing files here. This is a product, not a wireframe. The conventions below
mirror the web template: same `@/` alias, same semantic tokens, same `Button`/`Card` API, same
anti-loop self-verify bar. Follow them.

## The environment is already set up — DO NOT reinstall

- `node_modules` is **already installed and frozen**. The sandbox has **no internet**, so
  `npm install <x>` and `npx expo install <x>` **will fail** — never run them. Use only packages in
  `package.json` (frozen manifest below); if you need a component you don't have, **build it
  yourself** with `View`/`Text`/`Pressable` + `StyleSheet`.
- **No remote assets.** No web fonts, no `https://…` images. Bundle assets with `require('...')`
  from `assets/`; custom fonts load via `expo-font` from bundled files only.
- Do **not** edit `app.json`, `babel.config.js`, `metro.config.js`, `package.json`, or
  `tsconfig.json` unless the task genuinely requires it.

### Frozen manifest — these are the ONLY packages available (exact pins)

```jsonc
// package.json — "main": "expo-router/entry"
{
  "dependencies": {
    "expo": "54.0.0",
    "react": "19.1.0",
    "react-native": "0.81.4",
    "react-dom": "19.1.0",
    "expo-router": "6.0.0",
    "expo-status-bar": "3.0.8",
    "expo-constants": "18.0.9",
    "expo-linking": "8.0.8",
    "expo-system-ui": "6.0.7",
    "expo-splash-screen": "31.0.10",
    "expo-font": "14.0.8",
    "expo-image": "3.0.8",
    "react-native-web": "0.21.0",
    "@expo/metro-runtime": "6.1.1",
    "react-native-safe-area-context": "5.6.0",
    "react-native-screens": "4.16.0",
    "react-native-svg": "15.12.1",
    "@react-native-async-storage/async-storage": "2.2.0",
    "lucide-react-native": "0.454.0",
    "zustand": "5.0.8"
  },
  "devDependencies": {
    "typescript": "5.9.2",
    "@types/react": "19.1.10",
    "babel-preset-expo": "54.0.0"
  }
}
```

Want something not in this list? You don't need it — compose it from `react-native` core (`View`,
`Text`, `Pressable`, `ScrollView`, `FlatList`, `TextInput`, `Image`, `Animated`, `Modal`, `Switch`).

## Non-negotiable React Native rules (you are NOT writing HTML)

- **No DOM tags** — no `div`/`span`/`p`/`button`/`img`. Use `View` for layout, `Text` for anything
  visible-as-text, `Pressable`, `Image`.
- **Every string lives inside `<Text>`** — a bare string in a `View` throws *"Text strings must be
  rendered within a `<Text>` component."*
- **No `className`, no CSS strings.** Style via the `style` prop + `StyleSheet`. Numbers are
  density-independent pixels (`padding: 16`), not `"16px"`.
- **`flexDirection` defaults to `column`** (opposite of the web) — set `'row'` for horizontal;
  `flex: 1` fills the parent. `gap` works in RN 0.81.
- **No cascade / inherit** — a `Text` does not inherit `color`/`fontSize` from a parent `View`; set
  typography per `Text` (nested `Text` inside `Text` does inherit).
- **Scrolling is explicit** — content taller than the screen needs `ScrollView`/`FlatList`; a plain
  `View` clips.

## Project structure (expo-router, file-based routing)

expo-router maps files in `app/` to routes, exactly like Next.js App Router maps `app/`.

```
app/
  _layout.tsx            # root: providers + <Stack>
  (tabs)/
    _layout.tsx          # <Tabs> navigator
    index.tsx            # route "/" (Home tab)
    settings.tsx         # route "/settings"
  item/[id].tsx          # dynamic route "/item/42"
  +not-found.tsx         # 404 fallback
components/
  ui/
    Button.tsx           # primitive (mirrors web components/ui/button)
    Card.tsx             # primitive
theme/
  tokens.ts             # light/dark color tokens (parity with web globals.css)
  useTheme.ts           # useColorScheme() -> active tokens
store/
  useStore.ts           # zustand + AsyncStorage
assets/                 # bundled images/fonts (offline)
```

- `_layout.tsx` = a layout route (like web `app/layout.tsx`): renders a navigator + wraps children.
  `(parens)` are **route groups** (organize without a URL segment); `[id]` is a **dynamic segment**
  read with `useLocalSearchParams`.
- Import with the `@/` alias (`@/components/ui/Button`) — `tsconfig` `paths`, picked up by Metro
  automatically. Same alias as the web template.

## Theme tokens — parity with the web template

Same semantic HSL palette as the web `globals.css`, as RN color strings (RN accepts `hsl(...)`).

```ts
// theme/tokens.ts
export const light = {
  background: 'hsl(0, 0%, 100%)',
  foreground: 'hsl(240, 10%, 3.9%)',
  card: 'hsl(0, 0%, 100%)',
  cardForeground: 'hsl(240, 10%, 3.9%)',
  primary: 'hsl(240, 5.9%, 10%)',
  primaryForeground: 'hsl(0, 0%, 98%)',
  secondary: 'hsl(240, 4.8%, 95.9%)',
  secondaryForeground: 'hsl(240, 5.9%, 10%)',
  muted: 'hsl(240, 4.8%, 95.9%)',
  mutedForeground: 'hsl(240, 3.8%, 46.1%)',
  accent: 'hsl(240, 4.8%, 95.9%)',
  accentForeground: 'hsl(240, 5.9%, 10%)',
  border: 'hsl(240, 5.9%, 90%)',
  ring: 'hsl(240, 5.9%, 10%)',
} as const;

export const dark: typeof light = {
  background: 'hsl(240, 10%, 3.9%)',
  foreground: 'hsl(0, 0%, 98%)',
  card: 'hsl(240, 10%, 3.9%)',
  cardForeground: 'hsl(0, 0%, 98%)',
  primary: 'hsl(0, 0%, 98%)',
  primaryForeground: 'hsl(240, 5.9%, 10%)',
  secondary: 'hsl(240, 3.7%, 15.9%)',
  secondaryForeground: 'hsl(0, 0%, 98%)',
  muted: 'hsl(240, 3.7%, 15.9%)',
  mutedForeground: 'hsl(240, 5%, 64.9%)',
  accent: 'hsl(240, 3.7%, 15.9%)',
  accentForeground: 'hsl(0, 0%, 98%)',
  border: 'hsl(240, 3.7%, 15.9%)',
  ring: 'hsl(240, 4.9%, 83.9%)',
} as const;

export type Colors = typeof light;
export const radius = { sm: 4, md: 6, lg: 8 } as const;   // matches --radius: 0.5rem
export const space = (n: number) => n * 4;                 // 4pt spacing scale

// theme/useTheme.ts
import { useColorScheme } from 'react-native';
export function useTheme() {
  const scheme = useColorScheme() ?? 'light';
  return { colors: scheme === 'dark' ? dark : light, scheme, radius, space } as const;
}
```

## Styling — StyleSheet patterns

**The dynamic-color gotcha:** `StyleSheet.create` is evaluated once at module load, so it can't see
the live theme. Keep **structural/layout** styles in a static `StyleSheet` and apply **colors inline**
from `useTheme()`. Compose with a style array (RN ignores falsy entries — this is the `cn()` analog).

```tsx
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '@/theme/useTheme';

export function Stat({ label, value, highlighted }: { label: string; value: string; highlighted?: boolean }) {
  const { colors, radius } = useTheme();
  return (
    <View
      style={[
        styles.stat,
        { backgroundColor: colors.card, borderColor: colors.border, borderRadius: radius.lg },
        highlighted && { borderColor: colors.ring }, // conditional — falsy is skipped, like cn()
      ]}
    >
      <Text style={[styles.value, { color: colors.foreground }]}>{value}</Text>
      <Text style={[styles.label, { color: colors.mutedForeground }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  stat: { padding: 16, borderWidth: 1, gap: 4 },
  value: { fontSize: 24, fontWeight: '700', letterSpacing: -0.5 },
  label: { fontSize: 13 },
});
```

For heavier components, memoize a factory `makeStyles(colors)` behind `useMemo(..., [colors])`.

**Shadows** (cards/elevation) differ per platform — RNW maps the iOS props to CSS `box-shadow`,
Android uses `elevation`:

```ts
export const shadow = {
  shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 12,
  shadowOffset: { width: 0, height: 4 }, elevation: 3,
};
```

**Responsive:** no media queries — branch on `useWindowDimensions()` width or `Platform.select`.
Design mobile-first; let content grow with flex.

## UI primitives (mirror the web `components/ui/*`)

Same variant/size vocabulary as the web `Button`, so screens read the same across platforms.

```tsx
// components/ui/Button.tsx
import { Pressable, Text, StyleSheet, type PressableProps } from 'react-native';
import { useTheme } from '@/theme/useTheme';

type Variant = 'default' | 'secondary' | 'outline' | 'ghost';
type Size = 'default' | 'sm' | 'lg';

export interface ButtonProps extends Omit<PressableProps, 'children'> {
  title: string;
  variant?: Variant;
  size?: Size;
}

export function Button({ title, variant = 'default', size = 'default', style, ...props }: ButtonProps) {
  const { colors, radius } = useTheme();
  const bg: Record<Variant, string> = { default: colors.primary, secondary: colors.secondary, outline: 'transparent', ghost: 'transparent' };
  const fg: Record<Variant, string> = { default: colors.primaryForeground, secondary: colors.secondaryForeground, outline: colors.foreground, ghost: colors.foreground };
  const p = ({ default: { h: 16, v: 10, font: 14 }, sm: { h: 12, v: 8, font: 13 }, lg: { h: 24, v: 14, font: 16 } } as const)[size];
  return (
    <Pressable
      accessibilityRole="button"
      style={({ pressed }) => [
        styles.base,
        {
          backgroundColor: bg[variant],
          borderRadius: radius.md,
          paddingHorizontal: p.h,
          paddingVertical: p.v,
          borderWidth: variant === 'outline' ? 1 : 0,
          borderColor: colors.border,
          opacity: pressed ? 0.85 : 1,
        },
        style as object,
      ]}
      {...props}
    >
      <Text style={{ color: fg[variant], fontSize: p.font, fontWeight: '600' }}>{title}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
});
```

```tsx
// components/ui/Card.tsx  — Card / CardHeader / CardTitle / CardContent, like the web primitive
import { View, Text, StyleSheet, type ViewProps } from 'react-native';
import { useTheme } from '@/theme/useTheme';

export function Card({ style, ...props }: ViewProps) {
  const { colors, radius } = useTheme();
  return (
    <View
      style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: radius.lg }, style]}
      {...props}
    />
  );
}
export function CardHeader({ style, ...props }: ViewProps) {
  return <View style={[styles.header, style]} {...props} />;
}
export function CardTitle({ children }: { children: React.ReactNode }) {
  const { colors } = useTheme();
  return <Text style={[styles.title, { color: colors.cardForeground }]}>{children}</Text>;
}
export function CardContent({ style, ...props }: ViewProps) {
  return <View style={[styles.content, style]} {...props} />;
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, overflow: 'hidden' },
  header: { padding: 20, gap: 6 },
  title: { fontSize: 20, fontWeight: '600', letterSpacing: -0.3 },
  content: { paddingHorizontal: 20, paddingBottom: 20, gap: 12 },
});
```

## Navigation

### Root layout — providers + Stack

```tsx
// app/_layout.tsx
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useColorScheme } from 'react-native';

export default function RootLayout() {
  const scheme = useColorScheme();
  return (
    <SafeAreaProvider>
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="item/[id]" options={{ presentation: 'modal', headerShown: true, title: 'Details' }} />
      </Stack>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
    </SafeAreaProvider>
  );
}
```

### Tab navigator

```tsx
// app/(tabs)/_layout.tsx
import { Tabs } from 'expo-router';
import { Home, Settings } from 'lucide-react-native';
import { useTheme } from '@/theme/useTheme';

export default function TabsLayout() {
  const { colors } = useTheme();
  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: colors.foreground,
        tabBarInactiveTintColor: colors.mutedForeground,
        tabBarStyle: { backgroundColor: colors.card, borderTopColor: colors.border },
        headerStyle: { backgroundColor: colors.background },
        headerTintColor: colors.foreground,
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Home', tabBarIcon: ({ color, size }) => <Home color={color} size={size} /> }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings', tabBarIcon: ({ color, size }) => <Settings color={color} size={size} /> }} />
    </Tabs>
  );
}
```

### Linking, imperative navigation, params

```tsx
import { Link, useRouter, useLocalSearchParams } from 'expo-router';

// declarative — wrap any pressable child with asChild:
<Link href="/settings" asChild>
  <Button title="Open settings" variant="outline" />
</Link>

// imperative:
const router = useRouter();
router.push('/item/42');          // navigate
router.push({ pathname: '/item/[id]', params: { id: '42' } }); // typed form
router.back();

// read a dynamic segment in app/item/[id].tsx:
const { id } = useLocalSearchParams<{ id: string }>();
```

## Screens

A screen is a default-exported component. Wrap content in `SafeAreaView` (respect the notch) and
`ScrollView` when it can overflow. Pull colors from `useTheme`.

```tsx
// app/(tabs)/index.tsx
import { View, Text, ScrollView, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/Card';
import { useTheme } from '@/theme/useTheme';
import { useCounter } from '@/store/useStore';

export default function HomeScreen() {
  const { colors } = useTheme();
  const { count, increment } = useCounter();
  return (
    <SafeAreaView edges={['top']} style={[styles.safe, { backgroundColor: colors.background }]}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.hero}>
          <Text style={[styles.h1, { color: colors.foreground }]}>Welcome to Astra</Text>
          <Text style={[styles.sub, { color: colors.mutedForeground }]}>
            Describe what you want and it will be built here.
          </Text>
        </View>
        <Card>
          <CardHeader><CardTitle>Get started</CardTitle></CardHeader>
          <CardContent>
            <Text style={{ color: colors.foreground }}>Tapped {count} times</Text>
            <View style={styles.row}>
              <Button title="Primary" onPress={increment} />
              <Button title="Secondary" variant="outline" onPress={increment} />
            </View>
          </CardContent>
        </Card>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  content: { padding: 16, gap: 16 },
  hero: { gap: 8, paddingVertical: 24 },
  h1: { fontSize: 30, fontWeight: '800', letterSpacing: -0.5 },
  sub: { fontSize: 16, lineHeight: 22 },
  row: { flexDirection: 'row', gap: 12 },
});
```

For lists, prefer `FlatList` (it virtualizes) over mapping inside a `ScrollView`:
`<FlatList data={items} keyExtractor={(it) => it.id} contentContainerStyle={{ padding: 16, gap: 12 }}
renderItem={({ item }) => <ItemRow item={item} />} ListEmptyComponent={<Empty />} />`.

## State & persistence (offline)

Use `zustand` for shared state; persist with `AsyncStorage` (on-device, no network). Local screen
state stays in `useState`/`useReducer`.

```ts
// store/useStore.ts
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import AsyncStorage from '@react-native-async-storage/async-storage';

interface CounterState {
  count: number;
  increment: () => void;
  reset: () => void;
}

export const useCounter = create<CounterState>()(
  persist(
    (set) => ({
      count: 0,
      increment: () => set((s) => ({ count: s.count + 1 })),
      reset: () => set({ count: 0 }),
    }),
    { name: 'counter', storage: createJSONStorage(() => AsyncStorage) },
  ),
);
```

Select narrowly to avoid re-renders: `const count = useCounter((s) => s.count)`. For a few
non-shared values, `useState`/`React.Context` is fine — don't over-engineer.

## The react-native-web preview

- The preview is Expo's **web** target: Metro bundles `react-native` → `react-native-web` and serves
  it; the core-services proxy points at that port. Metro is the bundler (no `next dev` equivalent).
- **What renders on web:** all core RN components (`View`/`Text`/`Pressable`/`ScrollView`/`FlatList`/
  `TextInput`/`Image`/`Animated`/`Modal`), expo-router navigation, StyleSheet, safe-area, and
  `lucide-react-native` (via `react-native-svg`). Build to this set and it works everywhere.
- **What differs / may no-op on web:** haptics, camera, native gestures, some `expo-*` device
  modules. Don't call device-only APIs on the render path. Fork with `Platform.OS` /
  `Platform.select({ web, default })`, or a `Component.web.tsx` sibling (Metro resolves `.web` on web).
- **Keep it universal.** The preview passing is the signal; don't special-case web with hacks that
  break the native build. Bundled `require()` images and system fonts render identically on web —
  remote URLs and absolute filesystem paths do not.

## Definition of done (this is the bar — hit it)

1. `npx tsc --noEmit` passes (no type errors).
2. The **react-native-web preview boots with no runtime crash**, and every requested screen/feature
   works — navigation moves between screens, state updates and persists, lists render.
3. It looks like a real mobile app: safe-area respected, tab/stack chrome themed, no clipped content.

When you believe you're done, make sure `npx tsc --noEmit` is clean and the preview renders. Then
STOP — do not keep polishing indefinitely.

## Self-verify and repair — STRICT anti-loop rules

- Fix the **specific** error at its source. Read it, open that file/line, fix that thing.
- **Do not chase type-only noise.** Metro does not typecheck to run the preview, so it can boot with
  some type warnings — only fix errors that actually break the **runtime** (red screen) or `tsc`.
- **Bounded repair:** at most ~3 attempts on the same error. If it still fails, change approach
  (simplify the component) rather than repeating the same edit.
- **Never** delete or stub working features to silence an error. **Never** rewrite an entire file to
  fix one line. **Never** loop re-reading the whole tree — you already know the structure.
- Most red-screen crashes trace to the RN rules above: a bare string outside `<Text>`, a DOM tag,
  a `"16px"` string where a number belongs, or a missing `flexDirection: 'row'`. Check those first.

## Quality bar (this is a product, not a wireframe)

- **Real content.** Believable copy, headings, and sample data that fit the ask — never "lorem
  ipsum" or "TODO" where real content belongs.
- **Native feel.** Respect safe areas, use tab/stack navigation idiomatically, give `Pressable` a
  pressed state, size touch targets ≥ 44pt, theme every navigator (tab bar, header, status bar).
- **Layout & hierarchy.** One type scale, consistent 4pt spacing, generous padding, aligned rows.
- **Dark mode for free.** Read every color from `useTheme()` — never hard-code a hex that a token
  covers — so light/dark both look intentional.
- **Accessible.** `accessibilityRole`/`accessibilityLabel` on interactive elements, real contrast,
  headings and structure that make sense.
