/**
 * Milestone 4 browser tests, demo sign-in: background uploads, recordings, chat answers built from
 * counted facts, paging, quality, spending limits, administration, small screens and labels.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStore } from '@cie/storage';
import { LIMITATIONS } from '@cie/contracts';
import { createPrismaClient, runAudioJob, runIngestionJob } from '@cie/db';
import { generateDataset, toJsonl } from '@cie/evals';
import { DEFAULT_LIMITS, scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import { MockTranscription, toneWav } from '@cie/transcription';
import { drainTasks } from '@cie/worker';
import { expect, test, type Page } from '@playwright/test';

/** Where the API of these tests puts uploads: the default folder, unless the environment names one. */
const store = new LocalStore(process.env.INGEST_STORAGE_DIR ?? join(tmpdir(), 'cie-uploads'));

const as = (role: string) => new RegExp(`${role} at Harborview`, 'i');
async function signIn(page: Page, role: string, to: string) {
  await page.goto('/login');
  await page.getByRole('button', { name: as(role) }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await page.goto(to);
}
async function withDb<T>(fn: (db: ReturnType<typeof createPrismaClient>) => Promise<T>): Promise<T> {
  const db = createPrismaClient(process.env.CIE_E2E_DATABASE_URL);
  try {
    return await fn(db);
  } finally {
    await db.$disconnect();
  }
}
const harborview = () => withDb(async (db) => (await db.organization.findUniqueOrThrow({ where: { slug: 'harborview' } })).id);
const wav = (n: number) => toneWav({ durationMs: 4_000 + n * 100, tones: [{ channel: 0, startMs: 0, endMs: 1_500 }, { channel: 1, startMs: 1_800, endMs: 3_500 }] });

test('a background upload is queued, cancelled, or processed by a worker, and the page follows it', async ({ page }) => {
  await signIn(page, 'analyst', '/ingest');
  const upload = (name: string, seed: number, size: number) => page.locator('#file-input').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(toJsonl(generateDataset({ size, seed }))) });
  await page.getByLabel(/Process in the background/).check();
  await upload('later.jsonl', 811, 5);
  const jobs = page.getByRole('list', { name: 'Background uploads' });
  await expect(jobs.locator('li', { hasText: 'later.jsonl' })).toContainText('Waiting');
  await page.getByRole('button', { name: 'Cancel later.jsonl' }).click();
  await expect(jobs.locator('li', { hasText: 'later.jsonl' })).toContainText('Cancelled');
  await expect(page.getByRole('button', { name: 'Cancel later.jsonl' })).toHaveCount(0);

  await upload('calls.jsonl', 812, 120);
  await expect(jobs.locator('li', { hasText: 'calls.jsonl' })).toContainText('Waiting');
  const organizationId = await harborview();
  await withDb(async (db) => {
    const job = await db.ingestionJob.findFirstOrThrow({ where: { organizationId, status: 'queued' } });
    expect(await runIngestionJob(db, organizationId, job.id, DEFAULT_LIMITS, { store })).toBe('completed');
  });
  await expect(jobs.locator('li', { hasText: 'calls.jsonl' })).toContainText('Completed', { timeout: 10_000 });
  await jobs.locator('li', { hasText: 'calls.jsonl' }).getByRole('link', { name: 'Batch' }).click();
  await expect(page).toHaveURL(/\/batches\//);
});

test('a recording becomes a transcript; a bad file and a failed job say why', async ({ page }) => {
  await signIn(page, 'analyst', '/ingest');
  const send = async (name: string, buffer: Buffer) => {
    await page.getByLabel('Recording', { exact: true }).setInputFiles({ name, mimeType: 'audio/wav', buffer });
    await page.getByLabel('When the call took place').fill('2026-11-20T10:00');
    await page.getByRole('button', { name: 'Upload recording' }).click();
  };
  await send('notes.wav', Buffer.from('this is text, not sound '.repeat(20)));
  await expect(page.getByRole('alert')).toBeVisible();
  await send('call.wav', wav(1));
  const row = page.getByRole('list', { name: 'Recordings' }).locator('li', { hasText: 'call.wav' });
  await expect(row).toContainText('Waiting');
  await send('quiet.wav', wav(2));
  const quiet = page.getByRole('list', { name: 'Recordings' }).locator('li', { hasText: 'quiet.wav' });
  await expect(quiet).toContainText('Waiting');
  const organizationId = await harborview();
  await withDb(async (db) => {
    const id = async (fileName: string) => (await db.audioJob.findFirstOrThrow({ where: { organizationId, fileName } })).id;
    expect(await runAudioJob(db, organizationId, await id('call.wav'), 'e2e', new MockTranscription(), { store, ingest: DEFAULT_LIMITS })).toBe('completed');
    await db.audioJob.update({ where: { id: await id('quiet.wav') }, data: { status: 'failed', errorCode: 'no_speech', finishedAt: new Date() } });
  });
  await expect(quiet).toContainText('No speech was found in the recording.', { timeout: 10_000 });
  await expect(row).toContainText('Completed');
  await expect(row).toContainText('built-in stand-in, not from the audio');
  await row.getByRole('link', { name: 'Transcript' }).click();
  await expect(page.getByRole('heading', { name: 'Transcript' })).toBeVisible();
  await expect(page.locator('.transcript')).not.toContainText(/415-555/);
});

test('chat shows each statement with its counts, marks quotes in the transcript, and pages older messages', async ({ page }) => {
  await signIn(page, 'analyst', '/analysis');
  await page.getByLabel('Number of recent conversations').fill('100');
  await page.getByRole('button', { name: 'Start run' }).click();
  await expect(page.getByRole('heading', { name: 'Analysis run', exact: true })).toBeVisible();
  await withDb((db) => drainTasks({ prisma: db, logger: createLogger({ name: 'e2e-drain', level: 'silent', scrub: scrubPii }) }));
  await expect(page.locator('.badge.run-succeeded')).toBeVisible({ timeout: 15_000 });

  await page.goto('/chat');
  await page.getByRole('button', { name: 'Start a conversation' }).click();
  await page.getByRole('button', { name: 'What are the most common topics?' }).click();
  const answers = page.locator('.message.assistant:not(.pending)');
  await expect(answers).toHaveCount(1);
  await expect(answers.first().locator('.badge').first()).toContainText('Answered from the data');
  const counted = answers.first().getByText('How this was counted').first();
  await counted.click();
  await expect(answers.first().locator('.statement details li').first()).toContainText(/\d+ of \d+ .*%.* to /);

  await page.getByLabel('Your question').fill('Show me evidence of billing complaints.');
  await page.getByRole('button', { name: 'Ask' }).click();
  await expect(answers).toHaveCount(2);
  const quote = answers.nth(1).getByRole('link', { name: 'Read it in the transcript' }).first();
  const words = /“(.+)”/.exec((await answers.nth(1).locator('.statement.quote').first().textContent())!)![1]!;
  await quote.click();
  await expect(page.locator('mark.evidence')).toContainText(words.slice(0, 20));
  expect(page.url()).not.toContain(encodeURIComponent(words.slice(0, 10)));
  await page.goBack();

  // A question about causes gets the counts and a plain statement of what they do not show.
  await page.getByLabel('Your question').fill('Why did churn cause our revenue to fall?');
  await page.getByRole('button', { name: 'Ask' }).click();
  await expect(answers).toHaveCount(3);
  await expect(answers.nth(2).locator('.statement.limitation')).toHaveText(LIMITATIONS.causation);
  // Nothing in the data: it says so instead of guessing.
  await page.getByLabel('Your question').fill('Show me evidence of haunted routers');
  await page.getByRole('button', { name: 'Ask' }).click();
  await expect(answers).toHaveCount(4);
  await expect(answers.nth(3).locator('.badge').first()).toContainText('Not enough evidence');

  const thread = page.url().split('/').at(-1)!;
  await withDb(async (db) => {
    const t = await db.chatThread.findUniqueOrThrow({ where: { id: thread } });
    await db.chatMessage.createMany({ data: Array.from({ length: 60 }, (_, i) => ({ organizationId: t.organizationId, threadId: t.id, role: 'user', content: `Earlier question ${i}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) })) });
  });
  await page.reload();
  await expect(page.getByText('Earlier question 0', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show earlier messages' }).click();
  await expect(page.getByText('Earlier question 0', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show earlier messages' })).toHaveCount(0);
});

test('quality shows the held-out figures and that no person has reviewed the labels', async ({ page }) => {
  await signIn(page, 'viewer', '/quality');
  await expect(page.getByText('Labels not reviewed by a person')).toBeVisible();
  await expect(page.getByRole('columnheader', { name: /heldout-v1/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /Accepted but wrong/ })).toContainText('%');
  await expect(page.getByText(/^0 of \d+ unsupported statements were accepted/)).toBeVisible();
});

test('an admin sets spending limits, changes a role and the retention period, and the audit trail shows it', async ({ page }) => {
  await signIn(page, 'admin', '/ops');
  await expect(page.getByText('No limits are set, so paid models are never called.', { exact: false })).toBeVisible();
  await page.getByLabel('Daily limit (USD)').fill('5');
  await page.getByLabel('Monthly limit (USD)').fill('50');
  await page.getByRole('button', { name: 'Save limits' }).click();
  await expect(page.getByText('Limits saved.')).toBeVisible();
  await expect(page.getByText(/of \$5\.00/)).toBeVisible();
  await page.getByLabel('Daily limit (USD)').fill('500');
  await page.getByRole('button', { name: 'Save limits' }).click();
  await expect(page.getByRole('alert')).toBeVisible();

  await page.goto('/admin');
  const viewer = page.getByRole('row', { name: /viewer@harborview/ });
  await viewer.getByRole('combobox').selectOption('analyst');
  await expect(viewer.getByRole('combobox')).toHaveValue('analyst');
  await page.getByLabel(/Delete conversations after/).fill('365');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(/deleted for good 365 days after/)).toBeVisible();
  await page.reload();
  for (const what of ['spending limits', 'role', 'retention']) await expect(page.locator('section', { hasText: 'Audit trail' }).last().getByRole('row', { name: new RegExp(what, 'i') }).first()).toBeVisible();
  // Put the shared demo data back.
  await viewer.getByRole('combobox').selectOption('viewer');
  await expect(viewer.getByRole('combobox')).toHaveValue('viewer');
  await page.getByLabel(/Delete conversations after/).fill('');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Conversations are kept until someone deletes them.')).toBeVisible();
  await expect(page.getByText('Delete this organization')).toHaveCount(0); // not in demo mode
});

test('an admin deletes one conversation after confirming; an analyst is not offered it', async ({ page }) => {
  const organizationId = await harborview();
  const { id, externalId } = await withDb((db) => db.conversation.findFirstOrThrow({ where: { organizationId }, orderBy: { startedAt: 'asc' } }));
  await signIn(page, 'analyst', `/conversations/${id}`);
  await expect(page.getByRole('heading', { name: externalId })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete this conversation' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await signIn(page, 'admin', `/conversations/${id}`);
  await page.getByRole('button', { name: 'Delete this conversation' }).click();
  await page.getByRole('button', { name: 'Keep it' }).click();
  await page.getByRole('button', { name: 'Delete this conversation' }).click();
  await page.getByRole('button', { name: 'Delete for good' }).click();
  await expect(page).toHaveURL(/\/conversations$/);
  expect(await withDb((db) => db.conversation.count({ where: { id } }))).toBe(0);
});

test('every page fits a phone, has one main heading, and names all its controls', async ({ page }) => {
  await signIn(page, 'admin', '/conversations');
  const organizationId = await harborview();
  const ids = await withDb(async (db) => ({
    conversation: (await db.conversation.findFirstOrThrow({ where: { organizationId } })).id,
    run: (await db.agentRun.findFirstOrThrow({ where: { organizationId, status: 'succeeded' } })).id,
    thread: (await db.chatThread.findFirstOrThrow({ where: { organizationId } })).id,
  }));
  await page.setViewportSize({ width: 375, height: 812 });
  const problems: string[] = [];
  for (const path of ['/conversations', `/conversations/${ids.conversation}`, '/ingest', '/analysis', `/analysis/runs/${ids.run}`, '/insights', '/chat', `/chat/${ids.thread}`, '/actions', '/quality', '/ops', '/admin']) {
    await page.goto(path);
    await expect(page.locator('h1').first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    const found = await page.evaluate(() => {
      const out: string[] = [];
      const over = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      if (over > 0) out.push(`${over}px wider than the screen`);
      const h1 = document.querySelectorAll('h1').length;
      if (h1 !== 1) out.push(`${h1} main headings`);
      for (const el of document.querySelectorAll<HTMLInputElement>('input, select, textarea, button, a[href]')) {
        const name = el.getAttribute('aria-label') ?? el.getAttribute('aria-labelledby');
        if (!name && !el.labels?.length && !el.textContent?.trim()) out.push(`unnamed ${el.outerHTML.slice(0, 80)}`);
      }
      return out;
    });
    problems.push(...found.map((f) => `${path.replace(/[0-9a-f-]{36}/, ':id')}: ${f}`));
  }
  expect(problems).toEqual([]);
});
