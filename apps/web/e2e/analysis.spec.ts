/**
 * Milestone 2 browser tests: start a run in the UI, let a worker finish it (in-process drain, mock
 * provider, same database), then follow results from the run page to the topic explorer and into
 * a conversation's evidence. Real API and throwaway database.
 */
import { createPrismaClient } from '@cie/db';
import { generateDataset, toJsonl } from '@cie/evals';
import { scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import { drainTasks } from '@cie/worker';
import { expect, test, type Page } from '@playwright/test';

const ANALYST = /analyst at Harborview/i;
const VIEWER = /viewer at Harborview/i;

async function signIn(page: Page, who: RegExp, to: string) {
  await page.goto('/login');
  await page.getByRole('button', { name: who }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await page.goto(to);
}

async function drain(): Promise<string[]> {
  const prisma = createPrismaClient(process.env.CIE_E2E_DATABASE_URL);
  try {
    return await drainTasks({ prisma, logger: createLogger({ name: 'e2e-drain', level: 'silent', scrub: scrubPii }) });
  } finally {
    await prisma.$disconnect();
  }
}

test.describe('M2-web: analysis runs, topic explorer and evidence', () => {
  test('an analyst starts a run, sees it finish, explores a topic and follows a quote into the transcript', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await signIn(page, ANALYST, '/ingest');
    await page.locator('#file-input').setInputFiles({ name: 'analysis-e2e.jsonl', mimeType: 'application/octet-stream', buffer: Buffer.from(toJsonl(generateDataset({ size: 40, seed: 77 }))) });
    await expect(page.locator('.result .badge.status-completed, .result .badge.status-completed_with_errors')).toBeVisible();

    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Analysis' }).click();
    await page.getByLabel('Number of recent conversations').fill('40');
    await page.getByLabel('Sample size').fill('20');
    await page.getByRole('button', { name: 'Start run' }).click();
    await expect(page.getByRole('heading', { name: 'Analysis run', exact: true })).toBeVisible();
    await expect(page.locator('.badge.run-queued')).toBeVisible();
    await expect(page.getByText(/Deterministic rules, not a language model/)).toBeVisible();

    const outcomes = await drain();
    expect(outcomes.length).toBeGreaterThan(1);
    expect(outcomes.every((o) => o === 'succeeded')).toBe(true);
    // The page polls while the run is active and shows the result without a reload.
    await expect(page.locator('.badge.run-succeeded')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Topics' })).toBeVisible();
    await expect(page.locator('table').last().locator('tbody tr')).not.toHaveCount(0);

    await page.getByRole('link', { name: 'Open topic explorer' }).click();
    await expect(page.getByRole('heading', { name: 'Topic explorer' })).toBeVisible();
    const firstConversation = page.locator('table tbody tr td a.mono').first();
    await expect(firstConversation).toBeVisible();
    await firstConversation.click();

    await expect(page.getByRole('heading', { name: 'Analysis' })).toBeVisible();
    const quote = page.locator('button.quote').first();
    await expect(quote).toBeVisible();
    const quoted = (await quote.textContent())!.replace(/^“|”$/g, '');
    await quote.click();
    const mark = page.locator('mark.evidence');
    await expect(mark).toHaveCount(1);
    await expect(mark).toHaveText(quoted);
    expect(errors).toEqual([]);
  });

  // Runs after the first test in this file (workers: 1, files and tests in order) and reads its run.
  test('a viewer can read results but has no control to start or cancel runs', async ({ page }) => {
    await signIn(page, VIEWER, '/analysis');
    await expect(page.getByRole('heading', { name: 'Analysis', exact: true })).toBeVisible();
    await expect(page.getByText('Your role can view analysis results but not start runs.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start run' })).toHaveCount(0);
    const run = page.locator('table tbody tr a').first();
    await expect(run).toBeVisible();
    await run.click();
    await expect(page.getByRole('heading', { name: 'Analysis run', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel run' })).toHaveCount(0);
  });

  test('a conversation that was never analysed says so', async ({ page }) => {
    await signIn(page, ANALYST, '/ingest');
    const row = { external_id: 'never-analysed-0001', started_at: '2026-11-02T09:00:00Z', transcript: 'Agent: Hello, how can I help?\nCustomer: Just checking my plan.' };
    await page.locator('#file-input').setInputFiles({ name: 'never-analysed.jsonl', mimeType: 'application/octet-stream', buffer: Buffer.from(`${JSON.stringify(row)}\n`) });
    await expect(page.locator('.result .badge.status-completed')).toBeVisible();
    const prisma = createPrismaClient(process.env.CIE_E2E_DATABASE_URL);
    let id: string;
    try {
      id = (await prisma.conversation.findFirstOrThrow({ where: { externalId: 'never-analysed-0001', organization: { slug: 'harborview' } } })).id;
    } finally {
      await prisma.$disconnect();
    }
    await page.goto(`/conversations/${id}`);
    await expect(page.getByText('Not analysed yet. Start a run on the Analysis page.')).toBeVisible();
  });
});
