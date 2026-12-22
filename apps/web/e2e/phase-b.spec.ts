/**
 * Phase B browser tests: retries, malformed responses, refresh and sign-out during uploads, lost
 * responses, tenant switching with requests in flight, network loss. Real API and throwaway database.
 */
import { createPrismaClient } from '@cie/db';
import { expect, test, type Page } from '@playwright/test';

const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  pageErrors.set(page, errors);
});

function jsonl(prefix: string, n: number): string {
  return (
    Array.from({ length: n }, (_, i) =>
      JSON.stringify({
        external_id: `${prefix}-${i}`,
        started_at: '2026-10-01T10:00:00Z',
        transcript: `Agent: Hello caller ${i}, how can I help?\nCustomer: I have a question about bill number ${i}.`,
      }),
    ).join('\n') + '\n'
  );
}

async function signIn(page: Page, who: RegExp, to = '/ingest') {
  await page.goto('/login');
  await page.getByRole('button', { name: who }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await page.goto(to);
}
const HARBOR = /analyst at Harborview/i;
const CEDAR = /analyst at Cedar/i;

async function chooseFile(page: Page, name: string, content: string) {
  await page.locator('#file-input').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(content, 'utf8') });
}

async function throttle(page: Page, bytesPerSecond: number) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const set = (offline: boolean, uploadThroughput: number) =>
    cdp.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput });
  await set(false, bytesPerSecond);
  return { restore: () => set(false, -1), offline: () => set(true, bytesPerSecond) };
}

async function batchesByName(name: string) {
  const prisma = createPrismaClient(process.env.CIE_E2E_DATABASE_URL);
  try {
    return await prisma.ingestionBatch.findMany({ where: { fileName: name }, orderBy: { createdAt: 'asc' } });
  } finally {
    await prisma.$disconnect();
  }
}

async function poll<T>(probe: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await probe();
  while (!ok(value) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    value = await probe();
  }
  return value;
}

test.describe('B-web: retries and responses', () => {
  test('a 409 "still in progress" answer shows its message and offers Retry, which then succeeds', async ({ page }) => {
    await signIn(page, HARBOR);
    let first = true;
    await page.route('**/v1/ingestion/batches', async (route) => {
      if (route.request().method() !== 'POST' || !first) return route.fallback();
      first = false;
      await route.fulfill({
        status: 409,
        headers: { 'retry-after': '1', 'content-type': 'application/json' },
        body: JSON.stringify({
          error: {
            code: 'idempotency_request_in_progress',
            message: 'An upload with this Idempotency-Key is still being processed. Retry shortly.',
            requestId: 'req-e2e-409-0001',
            details: { batchId: '00000000-0000-4000-8000-000000000000', retryAfterSeconds: 1 },
          },
        }),
      });
    });
    await chooseFile(page, 'b409.jsonl', jsonl('b409', 3));
    await expect(page.getByRole('alert')).toContainText('still being processed');
    await expect(page.getByRole('link', { name: 'View the upload in progress' })).toBeVisible();
    await page.getByRole('button', { name: 'Retry upload' }).click();
    await expect(page.locator('.result .badge.status-completed')).toBeVisible();
    expect(pageErrors.get(page)).toEqual([]);
  });

  test('a 200 batch list with negative counters or a broken timestamp is shown as an error, not rendered', async ({ page }) => {
    await signIn(page, HARBOR);
    const bad = {
      items: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          status: 'completed',
          format: 'jsonl',
          fileName: 'x.jsonl',
          byteSize: 10,
          fileSha256: null,
          counts: { totalRows: 1, accepted: -5, duplicates: 0, rejected: 0, segments: 1 },
          redactions: {},
          error: null,
          retryOf: null,
          versions: { schema: 'cie.v1', parser: 'parse-v1', redaction: 'redact-v2' },
          createdBy: null,
          createdAt: 'yesterday',
          startedAt: null,
          completedAt: null,
        },
      ],
      nextCursor: null,
    };
    await page.route(/\/v1\/ingestion\/batches\?/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(bad) }));
    await page.reload();
    await expect(page.getByRole('alert').filter({ hasText: 'cannot read' })).toBeVisible();
    await expect(page.getByText('-5')).toHaveCount(0);
    expect(pageErrors.get(page)).toEqual([]);
  });

  test('a response lost after the server committed: Retry with the same key shows a truthful replay', async ({ page }) => {
    await signIn(page, HARBOR);
    let lost = false;
    await page.route('**/v1/ingestion/batches', async (route) => {
      if (route.request().method() !== 'POST' || lost) return route.fallback();
      lost = true;
      await route.fetch(); // the server receives and commits everything
      await route.abort('connectionreset'); // but the browser never sees the answer
    });
    await chooseFile(page, 'blost.jsonl', jsonl('blost', 4));
    await expect(page.getByRole('alert')).toContainText('Network error');
    await page.getByRole('button', { name: 'Retry upload' }).click();
    await expect(page.locator('.result .badge.status-completed')).toBeVisible();
    await expect(page.getByText('Replayed: this file was already uploaded')).toBeVisible();
    expect((await batchesByName('blost.jsonl')).map((b) => [b.status, b.acceptedCount])).toEqual([['completed', 4]]);
  });

  // Chromium's network emulation (context.setOffline and DevTools "offline") does not abort an upload
  // that is already in flight (tried: no error within 15 s), so this covers the network failing for
  // the upload request. Mid-transfer loss is covered against the real API by the client-abort,
  // refresh and process-kill tests.
  test('with the network gone the upload fails visibly; Retry once it is back completes it once', async ({ page }) => {
    await signIn(page, HARBOR);
    // context.setOffline also blocks Playwright's own file transfer, so the lost connection is
    // simulated where the browser sees it: the request fails with "internet disconnected".
    let down = true;
    await page.route('**/v1/ingestion/batches', (route) =>
      route.request().method() === 'POST' && down ? route.abort('internetdisconnected') : route.fallback(),
    );
    await chooseFile(page, 'boffline.jsonl', jsonl('boffline', 40));
    await expect(page.getByRole('alert')).toContainText('Network error');
    down = false;
    await page.getByRole('button', { name: 'Retry upload' }).click();
    await expect(page.locator('.result .badge.status-completed')).toBeVisible();
    const prisma = createPrismaClient(process.env.CIE_E2E_DATABASE_URL);
    expect(await prisma.conversation.count({ where: { externalId: { startsWith: 'boffline-' } } })).toBe(40);
    await prisma.$disconnect();
    expect(pageErrors.get(page)).toEqual([]);
  });
});

test.describe('B-web: navigation and sessions during uploads', () => {
  test('refreshing the page mid-upload leaves no batch stuck in "processing" and the page works afterwards', async ({ page }) => {
    await signIn(page, HARBOR);
    await throttle(page, 8 * 1024);
    await chooseFile(page, 'brefresh.jsonl', jsonl('brefresh', 400));
    await poll(() => batchesByName('brefresh.jsonl'), (b) => b.length === 1, 20_000);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Upload transcripts' })).toBeVisible();
    const after = await poll(() => batchesByName('brefresh.jsonl'), (b) => b[0]?.status === 'failed', 15_000);
    expect(after[0]).toMatchObject({ status: 'failed', errorCode: 'ingestion_interrupted' });
    expect(pageErrors.get(page)).toEqual([]);
  });

  test('signing out during an upload returns to sign-in; the server stops writing for that session', async ({ page }) => {
    await signIn(page, HARBOR);
    await throttle(page, 8 * 1024);
    await chooseFile(page, 'bsignout.jsonl', jsonl('bsignout', 1200));
    await poll(async () => (await batchesByName('bsignout.jsonl'))[0]?.acceptedCount ?? 0, (n) => n >= 250, 30_000);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Conversation Intelligence Engine' })).toBeVisible();
    const after = await poll(() => batchesByName('bsignout.jsonl'), (b) => b[0]?.status === 'failed', 40_000);
    expect(after[0]?.status).toBe('failed');
    expect(['authorization_revoked', 'ingestion_interrupted']).toContain(after[0]?.errorCode);
    expect(after[0]!.acceptedCount).toBeLessThan(1200);
    expect(pageErrors.get(page)).toEqual([]);
  });

  test('switching tenants while a request is still in flight never shows the old tenant\'s data', async ({ page }) => {
    await signIn(page, HARBOR);
    await chooseFile(page, 'btenant.jsonl', jsonl('harbor-only', 3));
    await expect(page.locator('.result .badge.status-completed')).toBeVisible();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/v1\/conversations\?/, async (route) => {
      const response = await route.fetch(); // Harborview's data, fetched with Harborview's cookie
      await held;
      await route.fulfill({ response });
    });
    await page.getByRole('link', { name: 'Conversations', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: CEDAR }).click();
    await expect(page.getByText('Cedar Ridge Utilities')).toBeVisible();
    release(); // the late Harborview response arrives now
    await page.waitForTimeout(1_000);
    await page.unroute(/\/v1\/conversations\?/);
    await page.getByRole('link', { name: 'Conversations', exact: true }).click();
    await page.waitForLoadState('networkidle');
    await expect(page.getByText(/harbor-only-/)).toHaveCount(0);
    expect(pageErrors.get(page)).toEqual([]);
  });
});
