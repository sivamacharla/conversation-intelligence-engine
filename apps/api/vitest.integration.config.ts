import { defineConfig } from 'vitest/config';

// Integration tests run against a real PostgreSQL database named *_test (see test/integration/global-setup.ts).
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    globalSetup: ['test/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
