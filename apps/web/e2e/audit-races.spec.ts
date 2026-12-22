/**
 * Browser regression tests from the milestone 1 adversarial audit. Each test states the expected
 * behaviour. They were written against commit 6d215d5 without changing production code, so some
 * fail until the matching defect is fixed.
 */
import { createPrismaClient } from '@cie/db';
import { expect, test, type Page } from '@playwright/test';

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  pageErrors.set(page, errors);
});

function jsonl(prefix: string, n: number, transcript?: (i: number) => string): string {
  return Array.from({ length: n }, (_, i) =>
    JSON.stringify({
      external_id: `${prefix}-${i}`,
      started_at: '2026-10-01T10:00:00Z',
      product: 'Mobile Plans',
      transcript: transcript ? transcript(i) : `Agent: Hello caller ${i}, how can I help?\nCustomer: I have a question about bill number ${i}.`,
    }),
  ).join('\n') + '\n';
}

/** Fault injection in the e2e throwaway database: inserts of `externalId` fail while installed. */
async function withDatabaseFault<T>(externalId: string, fn: (remove: () => Promise<void>) => Promise<T>): Promise<T> {
  const prisma = createPrismaClient(process.env.CIE_E2E_DATABASE_URL);
  const remove = async () => {
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_fault ON conversations');
    await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS e2e_fault()');
  };
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION e2e_fault() RETURNS trigger AS $$
    BEGIN
      IF NEW.external_id = '${externalId}' THEN RAISE EXCEPTION 'simulated database failure'; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe('CREATE TRIGGER e2e_fault BEFORE INSERT ON conversations FOR EACH ROW EXECUTE FUNCTION e2e_fault()');
  try {
    return await fn(remove);
  } finally {
    await remove();
    await prisma.$disconnect();
  }
}

async function signIn(page: Page, to = '/ingest') {
  await page.goto('/login');
  await page.getByRole('button', { name: /analyst at Harborview/i }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await page.goto(to);
}

async function chooseFile(page: Page, name: string, content: string) {
  await page.locator('#file-input').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(content, 'utf8') });
}

async function poll<T>(probe: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await probe();
  while (!ok(value) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    value = await probe();
  }
  return value;
}

interface BatchItem {
  id: string;
  status: string;
  fileName: string | null;
}

async function latestBatch(page: Page, fileName: string): Promise<BatchItem | undefined> {
  const res = await page.request.get('/v1/ingestion/batches?limit=10');
  const body = (await res.json()) as { items: BatchItem[] };
  return body.items.find((b) => b.fileName === fileName);
}

test.describe('WEB-01 malformed HTTP 200 responses', () => {
  test('an upload answered with 200 and an HTML body shows an error instead of crashing', async ({ page }) => {
    await signIn(page);
    await page.route('**/v1/ingestion/batches', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Proxy login page</body></html>' })
        : route.fallback(),
    );
    await chooseFile(page, 'web01-html.jsonl', jsonl('web01a', 2));
    await expect.soft(page.getByRole('alert'), 'error message shown').toBeVisible({ timeout: 5_000 });
    await expect.soft(page.getByRole('heading', { name: 'Upload transcripts' }), 'upload page still rendered').toBeVisible({ timeout: 1_000 });
    expect(pageErrors.get(page), 'uncaught page errors').toEqual([]);
  });

  test('an upload answered with 200 and JSON of the wrong shape shows an error instead of crashing', async ({ page }) => {
    await signIn(page);
    await page.route('**/v1/ingestion/batches', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 200, contentType: 'application/json', body: '{"status":"ok"}' })
        : route.fallback(),
    );
    await chooseFile(page, 'web01-shape.jsonl', jsonl('web01b', 2));
    await expect.soft(page.getByRole('alert'), 'error message shown').toBeVisible({ timeout: 5_000 });
    await expect.soft(page.getByRole('heading', { name: 'Upload transcripts' }), 'upload page still rendered').toBeVisible({ timeout: 1_000 });
    expect(pageErrors.get(page), 'uncaught page errors').toEqual([]);
  });

  test('a conversation list answered with 200 and {} shows an error state, not a blank page', async ({ page }) => {
    await signIn(page, '/ingest');
    await page.route(/\/v1\/conversations(\?.*)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.getByRole('link', { name: 'Conversations' }).click();
    await expect.soft(page.getByRole('alert'), 'error state shown').toBeVisible({ timeout: 5_000 });
    await expect.soft(page.getByRole('navigation', { name: 'Main' }), 'app shell still rendered').toBeVisible({ timeout: 1_000 });
    expect(pageErrors.get(page), 'uncaught page errors').toEqual([]);
  });

  test('a session check answered with 200 and {} does not crash the app', async ({ page }) => {
    await page.route('**/v1/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.goto('/conversations');
    await page.waitForLoadState('networkidle');
    expect.soft(pageErrors.get(page), 'uncaught page errors').toEqual([]);
    expect(await page.locator('#root').innerText(), 'rendered text').not.toBe('');
  });
});

test.describe('WEB-02 overlapping uploads', () => {
  test('dropping a second file while one is uploading does not start a second upload', async ({ page }) => {
    await signIn(page);
    let posts = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/ingestion/batches', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      posts++;
      if (posts === 1) await held;
      return route.fallback();
    });
    await chooseFile(page, 'web02-first.jsonl', jsonl('web02a', 3));
    await expect(page.getByText('Uploading')).toBeVisible();
    const transfer = await page.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['{"external_id":"web02b-0","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: Hi"}\n'], 'web02-second.jsonl'));
      return dt;
    });
    await page.locator('.dropzone').dispatchEvent('drop', { dataTransfer: transfer });
    await page.waitForTimeout(1_000);
    const postsWhileBusy = posts;
    release();
    await expect(page.locator('.result, [role="alert"]').first()).toBeVisible();
    expect(postsWhileBusy).toBe(1);
  });
});

test.describe('WEB-03 cancellation and retry against the real API', () => {
  test('cancelling mid-upload leaves no batch stuck in "processing", and Retry does not show a replayed stuck batch as done', async ({ page }) => {
    await signIn(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 16 * 1024 });
    await chooseFile(page, 'web03-slow.jsonl', jsonl('web03', 1200));

    const batch = await poll(() => latestBatch(page, 'web03-slow.jsonl'), (b) => b !== undefined, 20_000);
    expect(batch, 'the server created a batch while the upload was still in flight').toBeDefined();
    const committed = await poll(
      async () => {
        const res = await page.request.get(`/v1/conversations?batchId=${batch!.id}&limit=1`);
        return ((await res.json()) as { items: unknown[] }).items.length;
      },
      (n) => n > 0,
      20_000,
    );
    expect(committed, 'the first chunk was committed before cancelling').toBeGreaterThan(0);
    expect((await latestBatch(page, 'web03-slow.jsonl'))?.status, 'still uploading when Cancel is clicked').toBe('processing');

    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alert')).toContainText('Upload cancelled');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

    const after = await poll(() => latestBatch(page, 'web03-slow.jsonl'), (b) => b?.status !== 'processing', 10_000);
    expect.soft(after?.status, 'batch status 10 s after cancelling').not.toBe('processing');

    const retryResponse = page.waitForResponse((r) => r.url().endsWith('/v1/ingestion/batches') && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Retry upload' }).click();
    await retryResponse;
    await expect(page.locator('.result, [role="alert"]').first()).toBeVisible();
    expect.soft(await page.locator('.result .badge.status-processing').count(), 'result shows a batch still "Processing"').toBe(0);
    expect.soft(await page.getByText('Replayed: this file was already uploaded').count(), 'result is a replay of the cancelled batch').toBe(0);
  });

  test('Retry after a server error does not present a replay of the failed batch as a finished upload', async ({ page }) => {
    await signIn(page);
    // Remediation: the original trigger (an emoji on the 1500-character split point, D3) no longer
    // fails the batch, so a database fault is injected instead. Assertions are unchanged.
    await withDatabaseFault('web03e-0', async () => {
      await chooseFile(page, 'web03-500.jsonl', jsonl('web03e', 1));
      await expect(page.getByRole('alert')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Retry upload' })).toBeVisible();
      const retryResponse = page.waitForResponse((r) => r.url().endsWith('/v1/ingestion/batches') && r.request().method() === 'POST');
      await page.getByRole('button', { name: 'Retry upload' }).click();
      const res = await retryResponse;
      await expect(page.locator('.result, [role="alert"]').first()).toBeVisible();
      expect.soft(res.status(), 'HTTP status of the retry').not.toBe(200);
      expect.soft(await page.getByRole('alert').count(), 'an error is still shown after the retry').toBeGreaterThan(0);
      expect.soft(await page.getByText('Replayed: this file was already uploaded').count()).toBe(0);
    });
  });

  test('once the fault is gone, Retry resumes the failed upload and shows a completed batch', async ({ page }) => {
    await signIn(page);
    await withDatabaseFault('web04-299', async (remove) => {
      await chooseFile(page, 'web04.jsonl', jsonl('web04', 300));
      await expect(page.getByRole('alert')).toBeVisible();
      await remove();
      const retryResponse = page.waitForResponse((r) => r.url().endsWith('/v1/ingestion/batches') && r.request().method() === 'POST');
      await page.getByRole('button', { name: 'Retry upload' }).click();
      expect((await retryResponse).status()).toBe(201);
      await expect(page.locator('.result .badge.status-completed')).toBeVisible();
      await expect(page.getByText('Resumed an interrupted upload')).toBeVisible();
      await expect(page.locator('.result')).toContainText('300');
    });
  });
});

test.describe('WEB-05 mask highlighting (PD5)', () => {
  test('only masks the server generated are highlighted; literal "[SSN]" text is shown plainly', async ({ page }) => {
    await signIn(page);
    await chooseFile(page, 'web05.jsonl', jsonl('web05', 1, () => 'Customer: the form says [SSN] here and mine is 123-45-6789.'));
    await expect(page.locator('.result .badge.status-completed')).toBeVisible();
    await page.getByRole('link', { name: 'View conversations' }).click();
    await page.getByRole('link', { name: /web05-0/ }).first().click();
    const segment = page.locator('ol.segments mark.redaction');
    await expect(segment).toHaveCount(1);
    await expect(segment).toHaveAttribute('title', 'SSN removed before storage');
    await expect(page.getByText('the form says [SSN] here and mine is')).toBeVisible();
    expect(pageErrors.get(page)).toEqual([]);
  });
});
