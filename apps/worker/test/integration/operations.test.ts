/** What operators see of a running system, and what the organization's own product names do to an analysis. */
import { ANALYSIS_LIMITS } from '@cie/contracts';
import { systemLoad, createIngestionJob, type SeededTenant } from '@cie/db';
import { createEmfMetrics } from '@cie/observability';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearPrefix, createRun, db, ingestSynthetic, resetData, startTestWorker, testConfig, waitFor, waitForRun, type TestWorker } from './helpers';

let harbor: SeededTenant;
const workers: TestWorker[] = [];
beforeEach(async () => {
  harbor = (await resetData()).harborview!;
});
afterEach(async () => {
  for (const w of workers.splice(0)) {
    await w.stop();
    await clearPrefix(w.config.QUEUE_PREFIX);
  }
});
afterAll(() => db().$disconnect());

describe('metrics for the operator', () => {
  it('waiting work is counted over all organizations and has an age; an idle system has none', async () => {
    expect(await systemLoad(db())).toEqual({ waiting: 0, running: 0, oldestWaitingSeconds: 0, unsent: 0, deadLettered: 0 });
    const analyst = Object.values(harbor.users).find((u) => u.role === 'analyst')!.userId;
    const { job } = await createIngestionJob(db(), { organizationId: harbor.organizationId, userId: analyst, fileName: 'a.jsonl', byteSize: 1, sha256: 'a'.repeat(64), storagePath: `org/${harbor.organizationId}/${crypto.randomUUID()}.upload`, idempotencyKey: null });
    await db().ingestionJob.update({ where: { id: job.id }, data: { createdAt: new Date(Date.now() - 90_000) } });
    const load = await systemLoad(db());
    expect(load).toMatchObject({ waiting: 1, running: 0, unsent: 1 });
    expect(load.oldestWaitingSeconds).toBeGreaterThanOrEqual(89);
    expect(load.oldestWaitingSeconds).toBeLessThan(120);
  });
  it('a worker reports that it lives, what waits and what it finished, and nothing about anybody', async () => {
    const lines: string[] = [];
    const metrics = createEmfMetrics({ service: 'worker', environment: 'test', write: (l) => void lines.push(l), always: ['TasksFailed'] });
    await ingestSynthetic(harbor, 30, 7);
    const runId = await createRun(harbor, { scope: { latest: 30 }, options: { sampleSize: 10 } });
    workers.push(await startTestWorker(testConfig(), { metrics }));
    expect(await waitForRun(runId)).toBe('succeeded');
    await waitFor('levels', () => Promise.resolve((metrics.flush(), lines.some((l) => l.includes('"WorkerAlive":1')))));
    const sum = (name: string) => lines.reduce((n, l) => n + ((JSON.parse(l) as Record<string, number>)[name] ?? 0), 0);
    expect(sum('TasksSucceeded')).toBeGreaterThanOrEqual(2);
    expect(sum('TasksFailed')).toBe(0);
    // The mock costs nothing and says nothing about a model.
    expect(sum('ModelCalls')).toBe(0);
    expect(lines.join('')).not.toMatch(new RegExp(`${harbor.organizationId}|${runId}|@`));
  });
});

describe('product names', () => {
  it('a product the organization does not have is held for a person; its own names are accepted', async () => {
    await ingestSynthetic(harbor, 40, 11);
    // The uploaded file calls every product something else than the extractor does.
    await db().conversation.updateMany({ where: { organizationId: harbor.organizationId, product: 'Home Internet' }, data: { product: 'Fibre 500' } });
    const runId = await createRun(harbor, { scope: { latest: 40 }, options: { sampleSize: 10 } });
    workers.push(await startTestWorker(testConfig()));
    expect(await waitForRun(runId)).toBe('succeeded');
    const rows = await db().extraction.findMany({ where: { runId }, select: { fields: true } });
    const products = rows.map((r) => (r.fields as { product: { value: string | null; review: string; reasons: string[] } }).product).filter((p) => p.value !== null);
    const [foreign, own] = [products.filter((p) => p.value === 'Home Internet'), products.filter((p) => p.value !== 'Home Internet')];
    expect(foreign.length).toBeGreaterThan(0);
    for (const p of foreign) expect(p).toMatchObject({ review: 'needs_review', reasons: expect.arrayContaining(['not_in_catalogue']) as unknown });
    expect(own.some((p) => p.review === 'accepted')).toBe(true);
  });
});

describe('the default budget', () => {
  it('is enough for a run of the largest size, with room for a second look at a tenth of it', async () => {
    await ingestSynthetic(harbor, 520, 23);
    // Nothing about the budget: what somebody gets who presses the button.
    const runId = await createRun(harbor, { scope: { latest: ANALYSIS_LIMITS.maxConversations } });
    workers.push(await startTestWorker(testConfig({ WORKER_CONCURRENCY: '4' })));
    expect(await waitForRun(runId, 110_000)).toBe('succeeded');
    const run = await db().agentRun.findUniqueOrThrow({ where: { id: runId } });
    expect((run.summary as { conversations: number }).conversations).toBe(ANALYSIS_LIMITS.maxConversations);
    const [used] = await db().$queryRaw<Array<{ tokens: number; calls: number }>>`SELECT sum(input_tokens + output_tokens)::float8 AS tokens, count(*)::int AS calls FROM llm_calls WHERE run_id = ${runId}::uuid`;
    expect(used!.tokens * 1.1).toBeLessThan(ANALYSIS_LIMITS.defaultMaxTokens);
    expect(used!.calls * 1.1).toBeLessThan(ANALYSIS_LIMITS.defaultMaxRequests);
  }, 120_000);
});
