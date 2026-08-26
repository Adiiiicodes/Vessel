import { Stack } from 'expo-router';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { colors } from '@/lib/theme';

/**
 * Root layout. `expo-router` turns every file in `app/` into a route; this
 * `_layout` wraps them in a native Stack navigator and the safe-area provider.
 * Add `<Stack.Screen name="..." />` entries to set per-route options, or nest
 * more `_layout` files for tabs / grouped routes.
 */
export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: colors.background },
          headerTintColor: colors.foreground,
          headerTitleStyle: { fontWeight: '600' },
          contentStyle: { backgroundColor: colors.background },
        }}
      >
        <Stack.Screen name="index" options={{ title: 'Astra' }} />
      </Stack>
    </SafeAreaProvider>
  );
}
