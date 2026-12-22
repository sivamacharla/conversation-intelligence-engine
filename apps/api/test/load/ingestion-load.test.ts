/**
 * Load and timing checks for ingestion. Opt-in: run with `pnpm --filter @cie/api test:load`.
 * Each scenario prints one `LOAD_METRICS {...}` line with what it measured, then asserts the
 * invariants that must hold however the timing falls.
 */
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, db, HARBOR, jsonl, login, resetData, upload, type BatchJson, type TestApp } from '../integration/helpers';

const ROUNDS = Number(process.env.CIE_LOAD_ROUNDS ?? 10);
const CONCURRENCY = Number(process.env.CIE_LOAD_CONCURRENCY ?? 4);
const ROWS = Number(process.env.CIE_LOAD_ROWS ?? 400);

let t: TestApp;
let token: string;

beforeEach(async () => {
  await resetData();
  t = await createTestApp();
  token = await login(t.app, HARBOR.analyst);
});
afterEach(async () => {
  await t.app.close();
});

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: T[], seed: number): T[] {
  const rnd = mulberry32(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function conversationRow(id: string, i: number) {
  return {
    external_id: id,
    started_at: '2026-10-01T10:00:00Z',
    product: 'Mobile Plans',
    transcript: [
      'Agent: Thanks for calling, this is Sam. How can I help?',
      `Customer: My bill for account 88812${String(i).padStart(4, '0')} looks wrong, call me at 415-555-01${String(i % 100).padStart(2, '0')}.`,
      'Agent: I can check that for you now.',
      `Customer: It went up by ${i % 50} dollars this month.`,
      'Agent: I applied a credit and it will show on the next statement.',
      'Customer: Great, thanks.',
    ].join('\n'),
  };
}

const batchOf = (body: string) => (JSON.parse(body) as { batch: BatchJson }).batch;

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
};

/** Runs `fn` while sampling this process's CPU time, peak memory and event-loop delay. */
async function profiled<T>(fn: () => Promise<T>) {
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  let peakRss = process.memoryUsage().rss;
  let peakHeap = process.memoryUsage().heapUsed;
  const sampler = setInterval(() => {
    const m = process.memoryUsage();
    peakRss = Math.max(peakRss, m.rss);
    peakHeap = Math.max(peakHeap, m.heapUsed);
  }, 50);
  const cpu = process.cpuUsage();
  const started = performance.now();
  const value = await fn();
  const ms = performance.now() - started;
  const used = process.cpuUsage(cpu);
  clearInterval(sampler);
  loop.disable();
  return {
    value,
    ms: Math.round(ms),
    cpuMs: Math.round((used.user + used.system) / 1000),
    peakRssMb: Math.round(peakRss / 1048576),
    peakHeapMb: Math.round(peakHeap / 1048576),
    eventLoopDelayMs: { p50: Math.round(loop.percentile(50) / 1e6), p99: Math.round(loop.percentile(99) / 1e6), max: Math.round(loop.max / 1e6) },
  };
}
const metrics = (name: string, data: object) => console.warn(`LOAD_METRICS ${JSON.stringify({ scenario: name, ...data })}`);

describe('load', () => {
  it('overlapping concurrent uploads: deadlock and failure frequency', async () => {
    let uploads = 0;
    let non201 = 0;
    const statuses: Record<string, number> = {};
    const roundFailures: string[] = [];
    const started = Date.now();
    for (let round = 0; round < ROUNDS; round++) {
      const rows = Array.from({ length: ROWS }, (_, i) => conversationRow(`load${round}-${i}`, i));
      const results = await Promise.all(
        Array.from({ length: CONCURRENCY }, (_, c) => upload(t.app, { token, fileName: `load-${round}-${c}.jsonl`, content: jsonl(shuffled(rows, round * 100 + c)) })),
      );
      for (const r of results) {
        uploads++;
        statuses[r.statusCode] = (statuses[r.statusCode] ?? 0) + 1;
        if (r.statusCode !== 201) non201++;
      }
      const stored = await db().conversation.count({ where: { externalId: { startsWith: `load${round}-` } } });
      const ok = results.filter((r) => r.statusCode === 201).map((r) => batchOf(r.body));
      const accepted = ok.reduce((sum, b) => sum + b.counts.accepted, 0);
      const batches = await db().ingestionBatch.findMany({ where: { fileName: { startsWith: `load-${round}-` } } });
      for (const b of batches) {
        const committed = await db().conversation.count({ where: { batchId: b.id } });
        if (committed !== b.acceptedCount) roundFailures.push(`round ${round}: batch ${b.status} accepted=${b.acceptedCount} committed=${committed}`);
      }
      if (stored !== ROWS) roundFailures.push(`round ${round}: stored ${stored} of ${ROWS}`);
      if (results.every((r) => r.statusCode === 201) && accepted !== ROWS) roundFailures.push(`round ${round}: accepted sum ${accepted}`);
    }
    const logs = t.logs.join('');
    const deadlockLogs = (logs.match(/deadlock|40P01|P2034/gi) ?? []).length;
    const retryLogs = (logs.match(/"msg":"retrying chunk transaction"/g) ?? []).length;
    metrics('overlap', { rounds: ROUNDS, concurrency: CONCURRENCY, rowsPerUpload: ROWS, uploads, non201, statuses, deadlockLogMentions: deadlockLogs, chunkRetries: retryLogs, ms: Date.now() - started, invariantViolations: roundFailures });
    expect.soft(non201, 'uploads that did not return 201').toBe(0);
    expect.soft(roundFailures).toEqual([]);
  });

  it('cancelled upload: does the request finish, and how long until the batch leaves "processing"', async () => {
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (t.app.server.address() as AddressInfo).port;
    const boundary = `----cie-load-${randomUUID()}`;
    const key = `load-cancel-${randomUUID()}`;
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/ingestion/batches',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${token}`, 'idempotency-key': key },
    });
    req.on('error', () => undefined);
    req.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cancel.jsonl"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    req.write(jsonl(Array.from({ length: 260 }, (_, i) => conversationRow(`cancel-${i}`, i))));
    const find = () => db().ingestionBatch.findFirst({ where: { idempotencyKey: key } });
    let batch = await find();
    for (let i = 0; i < 100 && (!batch || (await db().conversation.count({ where: { batchId: batch.id } })) < 250); i++) {
      await new Promise((r) => setTimeout(r, 100));
      batch = await find();
    }
    const responseLogsBefore = t.logs.filter((l) => l.includes('"route":"/v1/ingestion/batches"') && l.includes('"method":"POST"')).length;
    const abortedAt = Date.now();
    req.destroy();
    const limitMs = Number(process.env.CIE_LOAD_CANCEL_WAIT_MS ?? 60_000);
    let status = batch?.status;
    let leftProcessingMs: number | null = null;
    while (Date.now() - abortedAt < limitMs) {
      status = (await find())?.status;
      if (status !== 'processing' && status !== 'received') {
        leftProcessingMs = Date.now() - abortedAt;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    const handlerFinished = t.logs.filter((l) => l.includes('"route":"/v1/ingestion/batches"') && l.includes('"method":"POST"')).length > responseLogsBefore;
    const closeStarted = Date.now();
    await t.app.close();
    metrics('cancel', { waitedMs: limitMs, statusAfterWait: status, leftProcessingMs, handlerFinished, appCloseMs: Date.now() - closeStarted });
    expect.soft(leftProcessingMs, 'ms until the batch left "processing"').not.toBeNull();
  });

  it('throughput: one 10,000-row upload (3 runs) and four concurrent 2,500-row uploads', async () => {
    const single: number[] = [];
    let bytes = 0;
    for (let run = 0; run < 3; run++) {
      const content = jsonl(Array.from({ length: 10_000 }, (_, i) => conversationRow(`tp${run}-${i}`, i)));
      bytes = Buffer.byteLength(content);
      const started = performance.now();
      const res = await upload(t.app, { token, fileName: `tp-${run}.jsonl`, content });
      single.push(Math.round(performance.now() - started));
      expect(res.statusCode).toBe(201);
      expect(batchOf(res.body).counts.accepted).toBe(10_000);
    }
    const parts = Array.from({ length: 4 }, (_, p) => jsonl(Array.from({ length: 2_500 }, (_, i) => conversationRow(`tpc${p}-${i}`, i))));
    const started = performance.now();
    const results = await Promise.all(parts.map((content, p) => upload(t.app, { token, fileName: `tpc-${p}.jsonl`, content })));
    const concurrentMs = Math.round(performance.now() - started);
    expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201, 201]);
    const sorted = [...single].sort((a, b) => a - b);
    metrics('throughput', { fileBytes: bytes, singleRunsMs: single, singleMedianMs: sorted[1], rowsPerSecond: Math.round(10_000 / (sorted[1]! / 1000)), concurrent4x2500Ms: concurrentMs });
  });
});

describe('profile', () => {
  it('uploads of 100, 1,000 and 10,000 conversations: time, CPU, memory, event-loop delay, database throughput', async () => {
    const results = [];
    for (const n of [100, 1_000, 10_000]) {
      const content = jsonl(Array.from({ length: n }, (_, i) => conversationRow(`prof${n}-${i}`, i)));
      const run = await profiled(() => upload(t.app, { token, fileName: `prof-${n}.jsonl`, content }));
      const batch = batchOf(run.value.body);
      expect(batch.counts.accepted).toBe(n);
      results.push({ conversations: n, bytes: Buffer.byteLength(content), ms: run.ms, conversationsPerSecond: Math.round(n / (run.ms / 1000)), segmentsPerSecond: Math.round(batch.counts.segments / (run.ms / 1000)), cpuMs: run.cpuMs, peakRssMb: run.peakRssMb, peakHeapMb: run.peakHeapMb, eventLoopDelayMs: run.eventLoopDelayMs });
    }
    metrics('profile-sizes', { results });
  });

  it('maximum-size transcripts (200,000 characters each)', async () => {
    const words = 'please check my bill the charge looks wrong and call me back at 415-555-0134 thanks ';
    const long = (i: number) => ({ external_id: `max-${i}`, started_at: '2026-10-01T10:00:00Z', transcript: `Customer: ${words.repeat(Math.floor(199_980 / words.length))}`.slice(0, 200_000) });
    const content = jsonl(Array.from({ length: 10 }, (_, i) => long(i)));
    const run = await profiled(() => upload(t.app, { token, fileName: 'max.jsonl', content }));
    const batch = batchOf(run.value.body);
    expect(batch.counts.accepted).toBe(10);
    metrics('profile-max-transcript', { transcripts: 10, charsEach: 200_000, bytes: Buffer.byteLength(content), segments: batch.counts.segments, ms: run.ms, msPerTranscript: Math.round(run.ms / 10), cpuMs: run.cpuMs, peakRssMb: run.peakRssMb, eventLoopDelayMs: run.eventLoopDelayMs });
  });

  it('latency percentiles: 40 sequential 100-row uploads and 8 concurrent 1,000-row uploads', async () => {
    const sequential: number[] = [];
    for (let k = 0; k < 40; k++) {
      const content = jsonl(Array.from({ length: 100 }, (_, i) => conversationRow(`seq${k}-${i}`, i)));
      const started = performance.now();
      const res = await upload(t.app, { token, fileName: `seq-${k}.jsonl`, content });
      sequential.push(performance.now() - started);
      expect(res.statusCode).toBe(201);
    }
    const parts = Array.from({ length: 8 }, (_, p) => jsonl(Array.from({ length: 1_000 }, (_, i) => conversationRow(`conc${p}-${i}`, i))));
    const concurrent: number[] = [];
    const run = await profiled(() =>
      Promise.all(
        parts.map(async (content, p) => {
          const started = performance.now();
          const res = await upload(t.app, { token, fileName: `conc-${p}.jsonl`, content });
          concurrent.push(performance.now() - started);
          return res.statusCode;
        }),
      ),
    );
    expect(run.value).toEqual(Array(8).fill(201));
    const summary = (v: number[]) => ({ p50: Math.round(percentile(v, 50)), p95: Math.round(percentile(v, 95)), p99: Math.round(percentile(v, 99)), max: Math.round(Math.max(...v)) });
    metrics('profile-latency', { sequential100Rows: { uploads: 40, ...summary(sequential) }, concurrent8x1000Rows: { ...summary(concurrent), wallMs: run.ms, cpuMs: run.cpuMs, peakRssMb: run.peakRssMb, eventLoopDelayMs: run.eventLoopDelayMs } });
  });

  it('failure and recovery rates with injected deadlocks (30% of first-chunk attempts)', async () => {
    await db().$executeRawUnsafe(`CREATE OR REPLACE FUNCTION load_flaky() RETURNS trigger AS $$
      BEGIN IF NEW.external_id LIKE 'flaky%-0' AND random() < 0.3 THEN RAISE EXCEPTION 'injected deadlock' USING ERRCODE = '40P01'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await db().$executeRawUnsafe('CREATE TRIGGER load_flaky BEFORE INSERT ON conversations FOR EACH ROW EXECUTE FUNCTION load_flaky()');
    const statuses: number[] = [];
    try {
      for (let k = 0; k < 40; k++) {
        const res = await upload(t.app, { token, fileName: `flaky-${k}.jsonl`, content: jsonl(Array.from({ length: 50 }, (_, i) => conversationRow(`flaky${k}-${i}`, i))) });
        statuses.push(res.statusCode);
      }
    } finally {
      await db().$executeRawUnsafe('DROP TRIGGER IF EXISTS load_flaky ON conversations');
      await db().$executeRawUnsafe('DROP FUNCTION IF EXISTS load_flaky()');
    }
    const retries = t.logs.filter((l) => l.includes('retrying chunk transaction')).length;
    const failed = statuses.filter((s) => s !== 201).length;
    const stored = await db().conversation.count({ where: { externalId: { startsWith: 'flaky' } } });
    const okBatches = await db().ingestionBatch.findMany({ where: { fileName: { startsWith: 'flaky-' }, status: 'completed' } });
    metrics('profile-recovery', { uploads: 40, injectedDeadlockProbabilityPerAttempt: 0.3, transactionRetries: retries, failedUploads: failed, failureRate: failed / 40, storedRows: stored, expectedRows: (40 - failed) * 50 });
    // Every upload that completed stored each row exactly once.
    expect(stored).toBe(okBatches.length * 50);
  });
});
