import { StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { colors, spacing, fontSize } from '@/lib/theme';

/**
 * Home screen (route "/"). This is a starter — replace the copy and build out
 * real screens as sibling files in `app/`. Styling is StyleSheet + tokens from
 * `@/lib/theme`; there is no Tailwind here.
 */
export default function Home() {
  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
      <View style={styles.container}>
        <View style={styles.hero}>
          <Text style={styles.title}>Welcome to Astra</Text>
          <Text style={styles.subtitle}>
            This is a starter screen. Describe what you want and it will be built here.
          </Text>
        </View>

        <Card style={styles.card}>
          <CardHeader>
            <CardTitle>Get started</CardTitle>
          </CardHeader>
          <CardContent style={styles.actions}>
            <Button label="Primary" onPress={() => {}} />
            <Button label="Secondary" variant="outline" onPress={() => {}} />
          </CardContent>
        </Card>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: colors.background,
  },
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing['2xl'],
    padding: spacing.xl,
  },
  hero: {
    alignItems: 'center',
    gap: spacing.md,
  },
  title: {
    fontSize: fontSize['4xl'],
    fontWeight: '700',
    letterSpacing: -0.5,
    color: colors.foreground,
    textAlign: 'center',
  },
  subtitle: {
    fontSize: fontSize.lg,
    color: colors.mutedForeground,
    textAlign: 'center',
    maxWidth: 340,
  },
  card: {
    width: '100%',
    maxWidth: 420,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.md,
  },
});
