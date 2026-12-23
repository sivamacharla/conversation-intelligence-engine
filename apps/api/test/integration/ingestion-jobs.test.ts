/** Asynchronous ingestion (stored upload → queued job → worker) and request tracing, on real PostgreSQL. */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IngestionJobDto } from '@cie/contracts';
import { MAX_PENDING_INGESTION_JOBS, runIngestionJob, type SeededTenant } from '@cie/db';
import { DEFAULT_LIMITS } from '@cie/ingestion';
import { initTracing, InMemorySpanExporter, type TracingHandle } from '@cie/observability';
import { LocalStore } from '@cie/storage';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CEDAR, createTestApp, db, get, HARBOR, jsonl, login, multipartBody, resetData, row, smokeJsonl, upload, type TestApp } from './helpers';

const storage = mkdtempSync(join(tmpdir(), 'cie-jobs-'));
const spans = new InMemorySpanExporter();
let tracing: TracingHandle;
let t: TestApp;
let app: FastifyInstance;
let tenants: Record<string, SeededTenant>;
let analyst: string;
let other: string;

const uploadJob = (token: string, fileName: string, content: Buffer | string, key?: string, target = () => app) => {
  const body = multipartBody(fileName, content);
  return target().inject({ method: 'POST', url: '/v1/ingestion/jobs', payload: body.payload, headers: { ...body.headers, authorization: `Bearer ${token}`, ...(key ? { 'idempotency-key': key } : {}) } });
};
const small = (n: number) => jsonl(Array.from({ length: 3 }, (_, i) => row(`job-${n}-${i}`)));
/** Every file below the storage folder, half-written ones included. */
const storedFiles = () => readdirSync(storage, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
const store = new LocalStore(storage);
/** A job holds a key; where that is depends on the storage. */
const fileOf = (row: { storagePath: string }) => join(storage, row.storagePath);

beforeAll(async () => {
  tracing = initTracing({ serviceName: 'cie-api-test', exporter: spans, simple: true });
  t = await createTestApp({ INGEST_STORAGE_DIR: storage });
  app = t.app;
});
beforeEach(async () => {
  tenants = await resetData();
  analyst = await login(app, HARBOR.analyst);
  other = await login(app, CEDAR.analyst);
  spans.reset();
});
afterAll(async () => {
  await app.close();
  await tracing.shutdown();
});

describe('asynchronous ingestion', () => {
  it('stores the upload, queues it, and the worker step ingests it and removes the file', async () => {
    const content = smokeJsonl();
    const res = await uploadJob(analyst, 'smoke.jsonl', content);
    expect(res.statusCode).toBe(202);
    expect(res.body).not.toContain(storage.replaceAll('\\', '\\\\'));
    const { job } = res.json<{ job: IngestionJobDto; replayed: boolean }>();
    expect(IngestionJobDto.parse(job)).toMatchObject({ status: 'queued', byteSize: content.length, sha256: createHash('sha256').update(content).digest('hex'), batchId: null });
    const row = await db().ingestionJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(existsSync(fileOf(row))).toBe(true);
    expect(row.storagePath).toMatch(new RegExp(`^org/${tenants.harborview!.organizationId}/`));

    const outcome = await runIngestionJob(db(), tenants.harborview!.organizationId, job.id, DEFAULT_LIMITS, { store });
    expect(outcome).toBe('completed');
    const done = IngestionJobDto.parse((await get(app, analyst, `/v1/ingestion/jobs/${job.id}`)).json());
    expect(done).toMatchObject({ status: 'completed', attempts: 1 });
    const batch = (await get(app, analyst, `/v1/ingestion/batches/${done.batchId}`)).json<{ status: string; counts: Record<string, number> }>();
    // Same outcome as the direct upload path on the same file (in another organization, so no duplicates).
    const direct = await upload(app, { token: other, fileName: 'smoke.jsonl', content });
    const expected = direct.json<{ batch: { status: string; counts: Record<string, number> } }>().batch;
    expect(batch.status).toBe(expected.status);
    expect(batch.counts).toEqual(expected.counts);
    expect(batch.counts.totalRows).toBe(100);
    expect(existsSync(fileOf(row))).toBe(false);
    // A duplicate queue message does nothing.
    expect(await runIngestionJob(db(), tenants.harborview!.organizationId, job.id, DEFAULT_LIMITS, { store })).toBe('skipped');
  });

  it('carries the request trace to the queued work', async () => {
    const res = await uploadJob(analyst, 'trace.jsonl', small(1));
    const { job } = res.json<{ job: IngestionJobDto }>();
    const event = await db().outboxEvent.findFirstOrThrow({ where: { topic: 'ingestion.process' } });
    const payload = event.payload as { jobId: string; traceparent?: string };
    expect(payload.jobId).toBe(job.id);
    const server = spans.getFinishedSpans().find((s) => s.name === 'POST /v1/ingestion/jobs');
    expect(server).toBeDefined();
    expect(payload.traceparent).toBe(`00-${server!.spanContext().traceId}-${server!.spanContext().spanId}-01`);
    expect(server!.attributes).toMatchObject({ 'http.route': '/v1/ingestion/jobs', 'http.response.status_code': 202, 'cie.organization': 'harborview' });
    // No URL, query string or body content is recorded on spans.
    expect(JSON.stringify(spans.getFinishedSpans().map((s) => s.attributes))).not.toMatch(/job-1-|Bearer|\?/);
  });

  it('replays the same Idempotency-Key and refuses it for a different file', async () => {
    const before = storedFiles();
    const a = await uploadJob(analyst, 'a.jsonl', small(2), 'job-key-0001');
    const b = await uploadJob(analyst, 'a.jsonl', small(2), 'job-key-0001');
    expect(b.statusCode).toBe(200);
    expect(b.json<{ job: { id: string }; replayed: boolean }>()).toMatchObject({ replayed: true, job: { id: a.json<{ job: { id: string } }>().job.id } });
    const c = await uploadJob(analyst, 'a.jsonl', small(3), 'job-key-0001');
    expect(c.statusCode).toBe(409);
    expect(await db().ingestionJob.count()).toBe(1);
    expect(storedFiles() - before).toBe(1);
  });

  it(`backpressure: concurrent uploads never queue more than ${MAX_PENDING_INGESTION_JOBS} jobs, and refused ones leave no file`, async () => {
    const before = storedFiles();
    const results = await Promise.all(Array.from({ length: 9 }, (_, i) => uploadJob(analyst, `c${i}.jsonl`, small(10 + i))));
    expect(results.filter((r) => r.statusCode === 202)).toHaveLength(MAX_PENDING_INGESTION_JOBS);
    const refused = results.filter((r) => r.statusCode === 429);
    expect(refused).toHaveLength(9 - MAX_PENDING_INGESTION_JOBS);
    expect(refused[0]!.json()).toMatchObject({ error: { code: 'rate_limited' } });
    expect(storedFiles() - before).toBe(MAX_PENDING_INGESTION_JOBS);
    // Another organization has its own allowance.
    expect((await uploadJob(other, 'cedar.jsonl', small(30))).statusCode).toBe(202);
  });

  it('refuses bad files before storing them', async () => {
    const before = storedFiles();
    expect((await uploadJob(analyst, 'notes.txt', 'hello')).statusCode).toBe(415);
    expect((await uploadJob(analyst, 'empty.jsonl', '')).json()).toMatchObject({ error: { code: 'invalid_file' } });
    const tiny = await createTestApp({ INGEST_STORAGE_DIR: storage, INGEST_MAX_UPLOAD_BYTES: '2048' });
    const token = await login(tiny.app, HARBOR.analyst);
    const big = await uploadJob(token, 'big.jsonl', jsonl(Array.from({ length: 40 }, (_, i) => row(`big-${i}`))), undefined, () => tiny.app);
    expect(big.statusCode).toBe(413);
    await tiny.app.close();
    expect(storedFiles()).toBe(before);
    expect(await db().ingestionJob.count()).toBe(0);
  });

  it('fails closed when the uploader loses access before the worker runs, and hides jobs from other tenants', async () => {
    const { job } = (await uploadJob(analyst, 'revoked.jsonl', small(40))).json<{ job: IngestionJobDto }>();
    expect((await get(app, other, `/v1/ingestion/jobs/${job.id}`)).statusCode).toBe(404);
    const userId = tenants.harborview!.users[HARBOR.analyst]!.userId;
    await db().membership.updateMany({ where: { userId, organizationId: tenants.harborview!.organizationId }, data: { role: 'viewer' } });
    expect(await runIngestionJob(db(), tenants.harborview!.organizationId, job.id, DEFAULT_LIMITS, { store })).toBe('failed');
    const failed = await db().ingestionJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'authorization_revoked' });
    expect(existsSync(fileOf(failed))).toBe(false);
    expect(await db().conversation.count({ where: { externalId: { startsWith: 'job-40-' } } })).toBe(0);
  });
});

describe('operational metrics', () => {
  it('are admin-only and report measured request latency and queue depth', async () => {
    await uploadJob(analyst, 'm.jsonl', small(50));
    expect((await get(app, analyst, '/v1/ops/metrics')).statusCode).toBe(403);
    const admin = await login(app, HARBOR.admin);
    const res = await get(app, admin, '/v1/ops/metrics?window=1h');
    expect(res.statusCode).toBe(200);
    const m = res.json<{ api: { requests: Array<{ route: string; count: number; p95: number }> }; queue: { ingestionJobsQueued: number; outboxPending: number }; llm: unknown[] }>();
    expect(m.queue).toMatchObject({ ingestionJobsQueued: 1, outboxPending: 1 });
    const route = m.api.requests.find((r) => r.route === 'POST /v1/ingestion/jobs');
    expect(route!.count).toBeGreaterThan(0);
    expect(route!.p95).toBeGreaterThan(0);
    expect((await get(app, admin, '/v1/ops/metrics?window=30d')).statusCode).toBe(422);
  });
});
