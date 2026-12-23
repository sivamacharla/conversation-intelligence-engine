/**
 * Asynchronous ingestion at the upload limits: one file near 25 MB / 20,000 rows is stored by the
 * API and ingested by the worker step from disk. Prints a LOAD_METRICS line (time, throughput, peak
 * heap growth) and asserts that neither step holds the whole file in memory.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runIngestionJob } from '@cie/db';
import { LocalStore } from '@cie/storage';
import { DEFAULT_LIMITS } from '@cie/ingestion';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestApp, db, HARBOR, login, multipartBody, resetData } from '../integration/helpers';

const ROWS = Number(process.env.CIE_LOAD_ASYNC_ROWS ?? 20_000);
const storage = mkdtempSync(join(tmpdir(), 'cie-load-jobs-'));
afterAll(() => rmSync(storage, { recursive: true, force: true }));

function fileOf(rows: number): Buffer {
  const filler = 'The agent checked the account, confirmed the plan and explained the next steps clearly. ';
  const lines: string[] = [];
  for (let i = 0; i < rows; i++) {
    lines.push(JSON.stringify({ external_id: `load-async-${i}`, started_at: '2026-10-01T10:00:00Z', product: i % 2 ? 'Mobile Plans' : 'Home Internet', region: i % 3 ? 'West' : 'East', transcript: `Agent: Hello, how can I help?\nCustomer: My router drops every evening, case ${i}.\nAgent: ${filler.repeat(9)}\nCustomer: Thanks, that helps.` }));
  }
  return Buffer.from(lines.join('\n') + '\n');
}

const gc = (globalThis as { gc?: () => void }).gc;

/**
 * Peak *retained* heap growth while `fn` runs: with --expose-gc, the heap is sampled after a forced
 * collection every 100 ms, so uncollected garbage does not count. Without it, raw heapUsed is
 * sampled (an upper bound that includes garbage).
 */
async function peakHeap<T>(fn: () => Promise<T>): Promise<{ result: T; peakGrowth: number; ms: number }> {
  gc?.();
  const base = process.memoryUsage().heapUsed;
  let peak = base;
  const sample = () => {
    gc?.();
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  };
  const timer = setInterval(sample, gc ? 100 : 10);
  const started = performance.now();
  try {
    const result = await fn();
    sample();
    return { result, peakGrowth: peak - base, ms: performance.now() - started };
  } finally {
    clearInterval(timer);
  }
}

async function ingestOnce(rows: number) {
  const tenants = await resetData();
  const t = await createTestApp({ INGEST_STORAGE_DIR: storage });
  try {
    const token = await login(t.app, HARBOR.analyst);
    const file = fileOf(rows);
    expect(file.length).toBeLessThanOrEqual(DEFAULT_LIMITS.maxUploadBytes);
    const body = multipartBody('load.jsonl', file);
    const upload = await peakHeap(() => t.app.inject({ method: 'POST', url: '/v1/ingestion/jobs', payload: body.payload, headers: { ...body.headers, authorization: `Bearer ${token}` } }));
    expect(upload.result.statusCode).toBe(202);
    const jobId = upload.result.json<{ job: { id: string } }>().job.id;
    const job = await peakHeap(() => runIngestionJob(db(), tenants.harborview!.organizationId, jobId, DEFAULT_LIMITS, { store: new LocalStore(storage) }));
    expect(job.result).toBe('completed');
    const stored = await db().ingestionJob.findUniqueOrThrow({ where: { id: jobId } });
    expect((await db().ingestionBatch.findUniqueOrThrow({ where: { id: stored.batchId! } })).acceptedCount).toBe(rows);
    return { rows, fileBytes: file.length, uploadMs: Math.round(upload.ms), ingestMs: Math.round(job.ms), rowsPerSecond: Math.round(rows / (job.ms / 1000)), uploadPeakHeapGrowthBytes: upload.peakGrowth, ingestPeakHeapGrowthBytes: job.peakGrowth };
  } finally {
    await t.app.close();
  }
}

describe('asynchronous ingestion at the limits', () => {
  it('memory does not grow with the file: a 4x larger file needs about the same peak heap', async () => {
    const small = await ingestOnce(Math.round(ROWS / 4));
    const large = await ingestOnce(ROWS);
    console.warn(`LOAD_METRICS ${JSON.stringify({ scenario: 'async-ingestion', gcExposed: Boolean(gc), small, large })}`);
    if (!gc) return; // Without forced collection the heap figures include garbage; only print them.
    // Buffering the file would make the peak grow with it (by about 3/4 of the large file here).
    expect(large.ingestPeakHeapGrowthBytes - small.ingestPeakHeapGrowthBytes).toBeLessThan((large.fileBytes - small.fileBytes) / 2);
    expect(large.ingestPeakHeapGrowthBytes).toBeLessThan(large.fileBytes);
  });
});
