import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    // End-to-end tests have a configuration of their own (`pnpm test:e2e`).
    // Live tests talk to real external services and only run when their NG_IT_* flag is set.
    exclude: ['node_modules/**', 'dist/**', 'tests/e2e/**'],
  },
});
