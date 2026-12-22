import { defineConfig } from '@playwright/test';
import { WEB_ORIGIN } from './e2e/stack';

/**
 * Browser tests run against their own stack: a throwaway database, an API process and a Vite dev
 * server on separate ports (see e2e/global-setup.ts).
 *
 * CIE_E2E_BROWSER picks the browser:
 * - `msedge` (default) or `chrome`: an installed browser, so local runs need no download;
 * - `chromium`: Playwright's own Chromium (`pnpm --filter @cie/web exec playwright install --with-deps chromium`),
 *   which is what CI uses on Ubuntu.
 * CIE_E2E_CHANNEL is accepted as an older name for the same setting.
 */
const browser = process.env.CIE_E2E_BROWSER ?? process.env.CIE_E2E_CHANNEL ?? 'msedge';
if (!['msedge', 'chrome', 'chromium'].includes(browser)) {
  throw new Error(`CIE_E2E_BROWSER must be msedge, chrome or chromium (got "${browser}")`);
}
const ci = Boolean(process.env.CI);

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  globalSetup: './e2e/global-setup.ts',
  workers: 1,
  fullyParallel: false,
  forbidOnly: ci,
  retries: 0,
  timeout: 60_000,
  reporter: ci ? [['list'], ['github']] : [['list']],
  outputDir: 'test-results',
  use: {
    baseURL: WEB_ORIGIN,
    ...(browser === 'chromium' ? { browserName: 'chromium' as const } : { channel: browser }),
    headless: true,
    trace: ci ? 'retain-on-failure' : 'off',
  },
});
