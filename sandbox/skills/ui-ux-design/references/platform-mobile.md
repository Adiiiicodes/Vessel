# Platform — mobile (Expo SDK 54 + React Native 0.81)

> The workspace `CONTRACT.md` is authoritative on what is installed; the `expo-react-native` skill has the kit API. This is the design detail.

**Installed:** `expo`, `expo-router`, `react-native`, `react-native-web`, `react-native-safe-area-context`, `react-native-screens`,
`expo-constants`, `expo-linking`, `expo-font`, `expo-secure-store`, plus `lucide-react-native` (icons), `react-native-svg`, `expo-haptics`,
`expo-blur`, `expo-linear-gradient`, `expo-image`, `expo-status-bar`, `expo-system-ui`, `@react-native-async-storage/async-storage`, `zustand`.
**Not installed:** `react-native-reanimated`, gesture-handler, `@expo/vector-icons`, `expo-symbols`, form/validation libraries; importing one
fails the bundle. Animate with RN `Animated` (`useNativeDriver: nativeDriver` from `@/lib/tokens`).

- **Tokens come from a hook, in light AND dark:** `const t = useTheme()` (`@/lib/use-theme`): `t.colors`, `t.space`, `t.shape`, `t.type`,
  `t.elevation(n)`, `t.motion`. `@/lib/theme` is the small light brand palette (`colors`, `spacing`, `radius`, `fontSize`) that dark mode
  and the kit derive from: restyle the brand there. Never hard-code a hex, weight or font family; text is `AppText variant`.
- **Build from the kit** (`@/components/kit`): `Screen`, `AppText`, `Icon`, `Button`, `IconButton`, `Card`, `ListItem`, `Section`, `SwitchRow`,
  `TextField`, `SegmentedControl`, `Badge`, `Chip`, `Avatar`, `Photo`, `Gradient`, `EmptyState`, `Skeleton`, `BottomSheet`, `useToast`,
  `ThemedTabs`, `AuthLayout`. Structural one-off styles go in a module-scope `StyleSheet.create`; compose with arrays.
- **Respect the hardware.** Insets come from `Screen` (never hard-code the notch or home indicator); forms live in `Screen` with the submit
  in `footer`; growable lists in **`FlatList`** with `keyExtractor` + `ListEmptyComponent`.
- **Native navigation, themed.** expo-router `Stack` + `ThemedTabs` carrying **3 to 5 top-level sections: sections, never actions**, no
  hamburger. Root screens get a large title (`Screen title`); detail screens `back`. Never break the platform back gesture.
- **Touch feedback + targets.** Every kit control has a pressed state, a haptic and a 44pt target; a custom `Pressable` should use `Press`.
  Set `accessibilityRole` and a label on every interactive element (`IconButton` makes the label mandatory).
- **Icons are lucide, one stroke width.** Tab bar, list rows (`IconTile`), buttons, fields, empty states. No emoji or text-glyph icons.
- **Don't ship a phone-shaped website:** no web-shaped nav bars, no hover-only affordances, no box-in-box-in-box framing; group rows in
  a `Section` instead of a card per row.
- **RN gotchas that break the render:** every visible string inside a text component; no DOM tags; numbers not `"16px"`; `flexDirection`
  defaults to `column`; text does not inherit colour or size from a `View`.
