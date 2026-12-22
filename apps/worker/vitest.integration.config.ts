import { defineConfig } from 'vitest/config';

// Needs PostgreSQL (a throwaway *_test database is created per run) and Redis (a unique key prefix per run).
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    globalSetup: ['../api/test/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 90_000,
    hookTimeout: 120_000,
  },
});
