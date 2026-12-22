import { defineConfig } from 'vitest/config';

// Opt-in load and timing checks (`pnpm --filter @cie/api test:load`). They use the same throwaway
// PostgreSQL database setup as the integration tests and print LOAD_METRICS lines.
export default defineConfig({
  test: {
    include: ['test/load/**/*.test.ts'],
    globalSetup: ['test/integration/global-setup.ts'],
    fileParallelism: false,
    // Lets memory measurements force a collection, so they count retained memory, not garbage.
    pool: 'forks',
    poolOptions: { forks: { execArgv: ['--expose-gc'] } },
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
