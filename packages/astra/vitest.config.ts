import { defineConfig } from 'vitest/config';

// Own config so vitest does not walk up to a parent root config (its setup file and include globs).
export default defineConfig({
  test: {
    environment: 'node',
    pool: 'forks',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
  },
});
