/**
 * Load and timing checks for ingestion. Opt-in: run with `pnpm --filter @cie/api test:load`.
 * Each scenario prints one `LOAD_METRICS {...}` line with what it measured, then asserts the
 * invariants that must hold however the timing falls.
 */
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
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
