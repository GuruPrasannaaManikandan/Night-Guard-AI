import { defineConfig } from 'vitest/config';

/** `pnpm test:e2e`: the built CLI against stand-in services. Apart from `pnpm test`, which it would slow down. */
export default defineConfig({
  test: {
    include: ['tests/e2e/**/*.e2e.test.ts'],
    globalSetup: ['tests/helpers/build.ts'],
    environment: 'node',
    maxWorkers: 3,
  },
});
