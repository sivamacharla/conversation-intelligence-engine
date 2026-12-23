/** Stored uploads processed by the real worker: queue, trace continuity and recovery. */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIngestionJob, type SeededTenant } from '@cie/db';
import { initTracing, InMemorySpanExporter, type TracingHandle } from '@cie/observability';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearPrefix, db, resetData, startTestWorker, testConfig, waitFor, type TestWorker } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'cie-worker-jobs-'));
const spans = new InMemorySpanExporter();
let tracing: TracingHandle;
let harbor: SeededTenant;
const workers: TestWorker[] = [];
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const PARENT = 'b7ad6b7169203331';

function storedUpload(rows: number, prefix: string): { path: string; size: number; sha256: string } {
  const content = Array.from({ length: rows }, (_, i) => JSON.stringify({ external_id: `${prefix}-${i}`, started_at: '2026-10-01T10:00:00Z', channel: 'voice', transcript: 'Agent: Hello, how can I help?\nCustomer: My router keeps dropping.' })).join('\n') + '\n';
  const path = join(dir, `${crypto.randomUUID()}.upload`);
  writeFileSync(path, content);
  return { path, size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') };
}
const job = async (rows: number, prefix: string, traceparent?: string) => {
  const f = storedUpload(rows, prefix);
  const analyst = Object.values(harbor.users).find((u) => u.role === 'analyst')!.userId;
  return (await createIngestionJob(db(), { organizationId: harbor.organizationId, userId: analyst, fileName: `${prefix}.jsonl`, byteSize: f.size, sha256: f.sha256, storagePath: f.path, idempotencyKey: null, traceparent })).job;
};
const status = async (id: string) => (await db().ingestionJob.findUniqueOrThrow({ where: { id } })).status;

beforeAll(() => {
  tracing = initTracing({ serviceName: 'cie-worker-test', exporter: spans, simple: true });
});
beforeEach(async () => {
  harbor = (await resetData()).harborview!;
  spans.reset();
});
afterEach(async () => {
  for (const w of workers.splice(0)) {
    await w.stop();
    await clearPrefix(w.config.QUEUE_PREFIX);
  }
});
afterAll(async () => {
  await tracing.shutdown();
  await db().$disconnect();
});

describe('ingestion jobs in the worker', () => {
  it('ingests a stored upload in a span that continues the request trace, then removes the file', async () => {
    const j = await job(250, 'trace', `00-${TRACE}-${PARENT}-01`);
    workers.push(await startTestWorker(testConfig({ INGEST_STORAGE_DIR: dir })));
    await waitFor('job', async () => (await status(j.id)) === 'completed');
    expect(await db().conversation.count({ where: { organizationId: harbor.organizationId, externalId: { startsWith: 'trace-' } } })).toBe(250);
    const row = await db().ingestionJob.findUniqueOrThrow({ where: { id: j.id } });
    expect(existsSync(row.storagePath)).toBe(false);
    const span = spans.getFinishedSpans().find((s) => s.name === 'job ingestion');
    expect(span?.spanContext().traceId).toBe(TRACE);
    expect(span?.parentSpanContext?.spanId).toBe(PARENT);
    expect(span?.attributes['cie.job.outcome']).toBe('completed');
  });

  it('a job whose worker died mid-run is queued again by the reconciler and completes exactly once', async () => {
    const j = await job(40, 'crash');
    await db().outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    // As if a worker claimed it and stopped: running, attempt counted, heartbeat long gone.
    await db().$executeRaw`UPDATE ingestion_jobs SET status = 'running', attempts = 1, updated_at = now() - interval '1 hour' WHERE id = ${j.id}::uuid`;
    const w = await startTestWorker(testConfig({ INGEST_STORAGE_DIR: dir, ORPHAN_AFTER_MS: '60000' }));
    workers.push(w);
    expect((await w.reconcileOnce()).ingestionJobs).toEqual({ requeued: 1, reannounced: 0, exhausted: 0 });
    await waitFor('job', async () => (await status(j.id)) === 'completed');
    expect(await db().conversation.count({ where: { externalId: { startsWith: 'crash-' } } })).toBe(40);
    expect(await db().ingestionBatch.count({ where: { idempotencyKey: `job:${j.id}` } })).toBe(1);
    expect((await db().ingestionJob.findUniqueOrThrow({ where: { id: j.id } })).attempts).toBe(2);
  });

  it('a queued job whose queue message was lost is announced again', async () => {
    const j = await job(10, 'lost');
    await db().outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    await db().$executeRaw`UPDATE ingestion_jobs SET updated_at = now() - interval '1 hour' WHERE id = ${j.id}::uuid`;
    const w = await startTestWorker(testConfig({ INGEST_STORAGE_DIR: dir, ORPHAN_AFTER_MS: '60000' }));
    workers.push(w);
    expect((await w.reconcileOnce()).ingestionJobs).toEqual({ requeued: 0, reannounced: 1, exhausted: 0 });
    await waitFor('job', async () => (await status(j.id)) === 'completed');
    // A second sweep finds nothing to do.
    expect((await w.reconcileOnce()).ingestionJobs).toEqual({ requeued: 0, reannounced: 0, exhausted: 0 });
  });

  it('a missing stored file fails the job once, without crashing the worker', async () => {
    const j = await job(5, 'gone');
    const row = await db().ingestionJob.findUniqueOrThrow({ where: { id: j.id } });
    const { rmSync } = await import('node:fs');
    rmSync(row.storagePath);
    workers.push(await startTestWorker(testConfig({ INGEST_STORAGE_DIR: dir })));
    await waitFor('job to fail', async () => (await status(j.id)) === 'failed', 60_000);
    expect(await db().ingestionJob.findUniqueOrThrow({ where: { id: j.id } })).toMatchObject({ attempts: 1, errorCode: 'upload_missing' });
    // The worker is still alive and takes the next job.
    const next = await job(3, 'after');
    await waitFor('next job', async () => (await status(next.id)) === 'completed');
  });
});
