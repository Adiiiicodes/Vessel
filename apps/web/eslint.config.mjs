/**
 * ESLint configuration for the project.
 * Features:
 * - Next.js/TypeScript rules
 * - Core web vitals checking
 * - Prettier integration
 * - Ignore patterns
 *
 * eslint-config-next v15+ exports native ESLint 9 flat-config arrays directly,
 * so FlatCompat / @eslint/eslintrc are not needed here and must NOT be used —
 * they trigger a "Converting circular structure to JSON" crash when the legacy
 * validator tries to serialise the react plugin that ships inside eslint-config-next.
 */

import coreWebVitalsConfig from 'eslint-config-next/core-web-vitals';
import typescriptConfig from 'eslint-config-next/typescript';
import prettierConfig from 'eslint-config-prettier';

const eslintConfig = [
  {
    ignores: [
      '**/node_modules/*',
      '**/.next/*',
      '**/playwright-report/*',
      '**/components/ui/*',
      'tailwind.config.ts',
      'out/**',
      'build/**',
      'next-env.d.ts',
    ],
  },
  // core-web-vitals spreads the base eslint-config-next config (which already
  // sets up the TS parser) then adds the stricter Core Web Vitals rules.
  ...coreWebVitalsConfig,
  // typescript spreads typescript-eslint recommended + Next-specific TS rules.
  ...typescriptConfig,
  // prettier must come last – it turns off any formatting rules that conflict.
  prettierConfig,
];

export default eslintConfig;
