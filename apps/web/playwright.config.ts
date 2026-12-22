import { defineConfig } from '@playwright/test';
import { WEB_ORIGIN } from './e2e/stack';

/**
 * Browser tests run against their own stack: a throwaway database, an API process and a Vite dev
 * server on separate ports (see e2e/global-setup.ts). They use an installed browser channel
 * (Edge by default; set CIE_E2E_CHANNEL=chrome for Chrome), so no browser download is needed.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  globalSetup: './e2e/global-setup.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    baseURL: WEB_ORIGIN,
    channel: process.env.CIE_E2E_CHANNEL ?? 'msedge',
    headless: true,
    trace: 'off',
  },
});
