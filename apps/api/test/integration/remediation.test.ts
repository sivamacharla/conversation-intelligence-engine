/**
 * Regression tests for the milestone 1 remediation (one section per root cause, D1-D17 and the
 * policy decisions PD1-PD6 in docs/audit/milestone-1-edge-audit.md). Real PostgreSQL, throwaway
 * database per run.
 */
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { reconcileStaleBatches } from '@cie/db';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, db, HARBOR, jsonl, login, resetData, row, upload, type BatchJson, type TestApp } from './helpers';

let t: TestApp;
let token: string;
let orgId: string;

beforeEach(async () => {
  await resetData();
  t = await createTestApp();
  token = await login(t.app, HARBOR.analyst);
  const me = await t.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } });
  orgId = me.json<{ organization: { id: string } }>().organization.id;
});

afterEach(async () => {
  await t.app.close();
});

/** Installs a BEFORE INSERT trigger on conversations for the duration of `fn` (fault injection). */
async function withFault<T>(condition: string, statement: string, fn: () => Promise<T>): Promise<T> {
  const client = db();
  await client.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION remediation_fault() RETURNS trigger AS $$
    BEGIN
      IF ${condition} THEN ${statement}; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await client.$executeRawUnsafe('CREATE TRIGGER remediation_fault BEFORE INSERT ON conversations FOR EACH ROW EXECUTE FUNCTION remediation_fault()');
  try {
    return await fn();
  } finally {
    await client.$executeRawUnsafe('DROP TRIGGER IF EXISTS remediation_fault ON conversations');
    await client.$executeRawUnsafe('DROP FUNCTION IF EXISTS remediation_fault()');
  }
}

describe('D4 error logs carry no transcript data or identifiers', () => {
  it('a database error that quotes the failing row is logged as type, codes and stack frames only', async () => {
    const res = await withFault("NEW.external_id = 'd4-fault'", "RAISE EXCEPTION 'failing row % says %', NEW.external_id, NEW.transcript_text", () =>
      upload(t.app, {
        token,
        fileName: 'd4.jsonl',
        content: jsonl([row('d4-ok'), row('d4-fault', 'Agent: the secret phrase is velvet otter canyon.')]),
      }),
    );
    expect(res.statusCode).toBe(500);
    const errorLines = t.logs.filter((l) => l.includes('"level":"error"'));
    expect(errorLines).toHaveLength(1);
    const all = t.logs.join('');
    expect(all).not.toContain('velvet otter canyon');
    expect(all).not.toContain('d4-fault');
    expect(all).not.toContain('failing row');
    const entry = JSON.parse(errorLines[0]!) as { err: { type: string; sqlState?: string; frames?: string[] } };
    expect(entry.err.type).toMatch(/^PrismaClient/);
    expect(entry.err.sqlState).toBe('P0001');
    expect(entry.err.frames?.length).toBeGreaterThan(0);
  });
});

type UploadBody = { batch: BatchJson & { retryOf: string | null; redactions: Record<string, number> }; replayed: boolean };
type ErrorBody = { error: { code: string; details?: { batchId?: string; replayed?: boolean; partial?: boolean; retryAfterSeconds?: number } } };

const rows = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => row(`${prefix}-${i}`, `Agent: Hello caller ${i}.\nCustomer: I have a question about bill ${i}.`));
const committed = (batchId: string) => db().conversation.count({ where: { batchId } });
const batchByKey = (key: string) =>
  db().ingestionBatch.findUnique({ where: { organizationId_idempotencyKey: { organizationId: orgId, idempotencyKey: key } } });

async function waitFor<T>(probe: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await probe();
  while (!ok(value) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    value = await probe();
  }
  return value;
}

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ host: '127.0.0.1', port: 0 });
  return (app.server.address() as AddressInfo).port;
}

/** A multipart upload over a real socket, written in parts. */
function openUpload(port: number, bearer: string, idempotencyKey: string) {
  const boundary = `----cie-rem-${randomUUID()}`;
  const req = httpRequest({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/v1/ingestion/batches',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${bearer}`, 'idempotency-key': idempotencyKey },
  });
  const response = new Promise<{ status: number; body: string } | { error: string }>((resolve) => {
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (error) => resolve({ error: error.message }));
  });
  req.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.jsonl"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  return {
    write: (text: string) => new Promise<void>((resolve) => req.write(text, () => resolve())),
    finish: () => new Promise<void>((resolve) => req.end(`\r\n--${boundary}--\r\n`, () => resolve())),
    abort: () => req.destroy(),
    response,
  };
}

describe('D1 Idempotency-Key semantics', () => {
  it('a request whose key belongs to a running upload gets an explicit 409 in-progress answer with Retry-After', async () => {
    await t.app.close();
    t = await createTestApp({ INGEST_IDEMPOTENCY_WAIT_MS: '200' });
    const port = await listen(t.app);
    const content = jsonl(rows('d1-active', 400));
    const slow = openUpload(port, token, 'd1-active-key');
    await slow.write(content.slice(0, Math.floor(content.length / 2)));
    const running = await waitFor(() => batchByKey('d1-active-key'), (b) => b?.status === 'processing');
    const second = await upload(t.app, { token, fileName: 'slow.jsonl', content, idempotencyKey: 'd1-active-key' });
    expect(second.statusCode).toBe(409);
    expect(second.headers['retry-after']).toMatch(/^\d+$/);
    const body = second.json<ErrorBody>();
    expect(body.error.code).toBe('idempotency_request_in_progress');
    expect(body.error.details?.batchId).toBe(running!.id);
    await slow.write(content.slice(Math.floor(content.length / 2)));
    await slow.finish();
    const first = await slow.response;
    expect('status' in first && first.status).toBe(201);
    const replay = await upload(t.app, { token, fileName: 'slow.jsonl', content, idempotencyKey: 'd1-active-key' });
    expect(replay.statusCode).toBe(200);
    expect(replay.json<UploadBody>().batch.id).toBe(running!.id);
    expect(await db().conversation.count()).toBe(400);
  });

  it('the same file under the key of a file-level failure returns the original error with details.replayed, never success', async () => {
    const binary = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x00, 0x00, 0x10, 0x20]);
    const first = await upload(t.app, { token, fileName: 'x.jsonl', content: binary, idempotencyKey: 'd1-file-fail' });
    const again = await upload(t.app, { token, fileName: 'x.jsonl', content: binary, idempotencyKey: 'd1-file-fail' });
    expect(first.statusCode).toBe(415);
    expect(again.statusCode).toBe(415);
    const body = again.json<ErrorBody>();
    expect(body.error.code).toBe('unsupported_media_type');
    expect(body.error.details).toMatchObject({ batchId: first.json<ErrorBody>().error.details?.batchId, replayed: true });
    expect(await db().ingestionBatch.count()).toBe(1);
  });

  it('an oversized file replays 413 for the same oversized upload and 409 for a smaller different file', async () => {
    await t.app.close();
    t = await createTestApp({ INGEST_MAX_UPLOAD_BYTES: '4096' });
    const big = jsonl(Array.from({ length: 6 }, (_, i) => row(`big-${i}`, `Agent: ${'word '.repeat(300)}`)));
    expect((await upload(t.app, { token, fileName: 'big.jsonl', content: big, idempotencyKey: 'd1-too-large' })).statusCode).toBe(413);
    expect((await upload(t.app, { token, fileName: 'big.jsonl', content: big, idempotencyKey: 'd1-too-large' })).statusCode).toBe(413);
    const small = await upload(t.app, { token, fileName: 'small.jsonl', content: jsonl([row('small-1')]), idempotencyKey: 'd1-too-large' });
    expect(small.statusCode).toBe(409);
    expect(small.json<ErrorBody>().error.code).toBe('idempotency_key_reused');
  });
});

describe('D1/D2 recovery of a failed batch under the same key', () => {
  const faultyRows = () => {
    const data = rows('rec', 300);
    data[279] = row('rec-fault');
    return jsonl(data);
  };

  it('after a database failure, the same upload recovers: new batch linked by retryOf, no duplicate writes, exact counters', async () => {
    const content = faultyRows();
    const failed = await withFault("NEW.external_id = 'rec-fault'", "RAISE EXCEPTION 'simulated failure'", () =>
      upload(t.app, { token, fileName: 'rec.jsonl', content, idempotencyKey: 'rec-key-0001' }),
    );
    expect(failed.statusCode).toBe(500);
    const first = await db().ingestionBatch.findFirstOrThrow({ where: { organizationId: orgId }, orderBy: { createdAt: 'asc' } });
    expect(first).toMatchObject({ status: 'failed', errorCode: 'internal_error', acceptedCount: 250 });
    expect(await committed(first.id)).toBe(250);

    const recovered = await upload(t.app, { token, fileName: 'rec.jsonl', content, idempotencyKey: 'rec-key-0001' });
    expect(recovered.statusCode).toBe(201);
    const body = recovered.json<UploadBody>();
    expect(body.replayed).toBe(false);
    expect(body.batch.retryOf).toBe(first.id);
    expect(body.batch.counts).toMatchObject({ totalRows: 300, accepted: 50, duplicates: 250, rejected: 0 });
    expect(await db().conversation.count({ where: { organizationId: orgId } })).toBe(300);
    const old = await db().ingestionBatch.findUniqueOrThrow({ where: { id: first.id } });
    expect(old).toMatchObject({ idempotencyKey: null, supersededIdempotencyKey: 'rec-key-0001' });

    const replay = await upload(t.app, { token, fileName: 'rec.jsonl', content, idempotencyKey: 'rec-key-0001' });
    expect(replay.statusCode).toBe(200);
    expect(replay.json<UploadBody>().batch.id).toBe(body.batch.id);
  });

  it('repeated failing retries form a retryOf chain; the final success stores every row exactly once', async () => {
    const content = faultyRows();
    const ids: string[] = [];
    await withFault("NEW.external_id = 'rec-fault'", "RAISE EXCEPTION 'simulated failure'", async () => {
      for (let i = 0; i < 3; i++) {
        const res = await upload(t.app, { token, fileName: 'rec.jsonl', content, idempotencyKey: 'rec-key-chain' });
        expect(res.statusCode).toBe(500);
      }
    });
    const final = await upload(t.app, { token, fileName: 'rec.jsonl', content, idempotencyKey: 'rec-key-chain' });
    expect(final.statusCode).toBe(201);
    const batches = await db().ingestionBatch.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'asc' } });
    expect(batches.map((b) => b.status)).toEqual(['failed', 'failed', 'failed', 'completed']);
    for (let i = 1; i < batches.length; i++) expect(batches[i]!.retryOfBatchId).toBe(batches[i - 1]!.id);
    for (const b of batches) {
      ids.push(b.id);
      expect(b.acceptedCount, `batch ${b.status}`).toBe(await committed(b.id));
    }
    expect(batches.filter((b) => b.idempotencyKey === 'rec-key-chain')).toHaveLength(1);
    expect(await db().conversation.count({ where: { organizationId: orgId } })).toBe(300);
    expect(batches.reduce((sum, b) => sum + b.acceptedCount, 0)).toBe(300);
  });

  it('two concurrent retries of a failed key: one recovers (201), the other replays it (200)', async () => {
    const content = faultyRows();
    await withFault("NEW.external_id = 'rec-fault'", "RAISE EXCEPTION 'simulated failure'", () =>
      upload(t.app, { token, fileName: 'rec.jsonl', content, idempotencyKey: 'rec-key-race' }),
    );
    const [a, b] = await Promise.all([
      upload(t.app, { token, fileName: 'rec.jsonl', content, idempotencyKey: 'rec-key-race' }),
      upload(t.app, { token, fileName: 'rec.jsonl', content, idempotencyKey: 'rec-key-race' }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    expect(a.json<UploadBody>().batch.id).toBe(b.json<UploadBody>().batch.id);
    expect(await db().ingestionBatch.count({ where: { organizationId: orgId } })).toBe(2);
    expect(await db().conversation.count({ where: { organizationId: orgId } })).toBe(300);
  });

  it('a different file under the key of an interrupted batch is a 409, not a recovery', async () => {
    await withFault("NEW.external_id = 'rec-fault'", "RAISE EXCEPTION 'simulated failure'", () =>
      upload(t.app, { token, fileName: 'rec.jsonl', content: faultyRows(), idempotencyKey: 'rec-key-diff' }),
    );
    const other = await upload(t.app, { token, fileName: 'other.jsonl', content: jsonl(rows('other', 5)), idempotencyKey: 'rec-key-diff' });
    expect(other.statusCode).toBe(409);
    expect(other.json<ErrorBody>().error.code).toBe('idempotency_key_reused');
  });
});

describe('D2/D6 leases, fencing and durable counters', () => {
  it('counters are committed with each chunk, so a running batch already shows its committed rows', async () => {
    const port = await listen(t.app);
    const slow = openUpload(port, token, 'd6-live-key');
    await slow.write(jsonl(rows('d6', 260)));
    const batch = await waitFor(() => batchByKey('d6-live-key'), (b) => (b?.acceptedCount ?? 0) >= 250);
    expect(batch).toMatchObject({ status: 'processing', acceptedCount: 250, segmentCount: 500 });
    expect(await committed(batch!.id)).toBe(250);
    expect(batch!.heartbeatAt).not.toBeNull();
    slow.abort();
    await slow.response;
  });

  it('the reconciler fails only batches whose lease expired; a live one is untouched', async () => {
    const res = await upload(t.app, { token, fileName: 'live.jsonl', content: jsonl(rows('live', 3)) });
    const done = res.json<UploadBody>().batch.id;
    const stale = await db().ingestionBatch.create({
      data: { organizationId: orgId, status: 'processing', schemaVersion: 'cie.v1', parserVersion: 'parse-v1', redactionVersion: 'redact-v1' },
    });
    await db().$executeRaw`UPDATE ingestion_batches SET heartbeat_at = now() - interval '10 minutes' WHERE id = ${stale.id}::uuid`;
    const fresh = await db().ingestionBatch.create({
      data: { organizationId: orgId, status: 'processing', schemaVersion: 'cie.v1', parserVersion: 'parse-v1', redactionVersion: 'redact-v1' },
    });
    await db().$executeRaw`UPDATE ingestion_batches SET heartbeat_at = now() WHERE id = ${fresh.id}::uuid`;
    expect(await reconcileStaleBatches(db(), { leaseMs: 60_000 })).toEqual([stale.id]);
    expect((await db().ingestionBatch.findUniqueOrThrow({ where: { id: stale.id } })).errorCode).toBe('ingestion_interrupted');
    expect((await db().ingestionBatch.findUniqueOrThrow({ where: { id: fresh.id } })).status).toBe('processing');
    expect((await db().ingestionBatch.findUniqueOrThrow({ where: { id: done } })).status).toBe('completed');
  });

  it('a worker that lost its lease is fenced: its next chunk rolls back and it reports ingestion_interrupted', async () => {
    const port = await listen(t.app);
    const slow = openUpload(port, token, 'd2-fenced');
    await slow.write(jsonl(rows('fence-a', 260)));
    const batch = await waitFor(() => batchByKey('d2-fenced'), (b) => (b?.acceptedCount ?? 0) >= 250);
    await db().$executeRaw`UPDATE ingestion_batches SET heartbeat_at = now() - interval '10 minutes' WHERE id = ${batch!.id}::uuid`;
    expect(await reconcileStaleBatches(db(), { leaseMs: 1_000, only: { id: batch!.id, organizationId: orgId } })).toEqual([batch!.id]);
    await slow.write(jsonl(rows('fence-b', 260)));
    await slow.finish();
    const res = await slow.response;
    expect('status' in res && res.status).toBe(503);
    expect('status' in res && (JSON.parse(res.body) as ErrorBody).error.code).toBe('ingestion_interrupted');
    expect(await committed(batch!.id)).toBe(250);
    expect((await db().ingestionBatch.findUniqueOrThrow({ where: { id: batch!.id } })).acceptedCount).toBe(250);
  });
});

describe('PD2 access revoked during an upload', () => {
  async function revokeMidUpload(revoke: () => Promise<unknown>) {
    const port = await listen(t.app);
    const slow = openUpload(port, token, `pd2-${randomUUID()}`);
    await slow.write(jsonl(rows(`pd2-a-${randomUUID().slice(0, 6)}`, 260)));
    const batch = await waitFor(
      () => db().ingestionBatch.findFirst({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' } }),
      (b) => (b?.acceptedCount ?? 0) >= 250,
    );
    await revoke();
    await slow.write(jsonl(rows(`pd2-b-${randomUUID().slice(0, 6)}`, 260)));
    await slow.finish();
    const res = await slow.response;
    return { res, batch: await db().ingestionBatch.findUniqueOrThrow({ where: { id: batch!.id } }) };
  }

  it('a role downgrade to viewer stops writes at the next chunk boundary with 403 authorization_revoked', async () => {
    const user = await db().user.findUniqueOrThrow({ where: { email: HARBOR.analyst } });
    const { res, batch } = await revokeMidUpload(() =>
      db().membership.update({ where: { organizationId_userId: { organizationId: orgId, userId: user.id } }, data: { role: 'viewer' } }),
    );
    expect('status' in res && res.status).toBe(403);
    const body = 'status' in res ? (JSON.parse(res.body) as ErrorBody) : null;
    expect(body?.error).toMatchObject({ code: 'authorization_revoked', details: { batchId: batch.id, partial: true } });
    expect(batch).toMatchObject({ status: 'failed', errorCode: 'authorization_revoked', acceptedCount: 250 });
    expect(await committed(batch.id)).toBe(250);
  });

  it('signing out (session revoked) mid-upload stops writes the same way', async () => {
    const { res, batch } = await revokeMidUpload(() => db().session.updateMany({ where: { revokedAt: null }, data: { revokedAt: new Date() } }));
    expect('status' in res && res.status).toBe(403);
    expect(batch).toMatchObject({ status: 'failed', errorCode: 'authorization_revoked', acceptedCount: 250 });
  });
});

describe('D7 deadlocks: ordered inserts and bounded transaction retry', () => {
  async function withAttemptCounter<T>(fn: () => Promise<T>): Promise<T> {
    await db().$executeRawUnsafe('CREATE SEQUENCE IF NOT EXISTS remediation_attempts');
    try {
      return await fn();
    } finally {
      await db().$executeRawUnsafe('DROP SEQUENCE IF EXISTS remediation_attempts');
    }
  }

  it('a chunk that hits a deadlock twice is retried and commits once, with exact counters', async () => {
    const res = await withAttemptCounter(() =>
      withFault(
        "NEW.external_id = 'dl-0'",
        "IF nextval('remediation_attempts') <= 2 THEN RAISE EXCEPTION 'simulated deadlock' USING ERRCODE = '40P01'; END IF",
        () => upload(t.app, { token, fileName: 'dl.jsonl', content: jsonl(rows('dl', 300)) }),
      ),
    );
    expect(res.statusCode).toBe(201);
    expect(res.json<UploadBody>().batch.counts).toMatchObject({ accepted: 300, duplicates: 0, rejected: 0 });
    expect(await db().conversation.count({ where: { organizationId: orgId } })).toBe(300);
    expect(await db().transcriptSegment.count({ where: { organizationId: orgId } })).toBe(600);
    expect(t.logs.filter((l) => l.includes('retrying chunk transaction'))).toHaveLength(2);
  });

  it('the retry is bounded: a chunk that always deadlocks fails the batch after 5 attempts, earlier chunks intact', async () => {
    const data = rows('dl2', 300);
    const res = await withFault(
      "NEW.external_id = 'dl2-280'",
      "RAISE EXCEPTION 'simulated deadlock' USING ERRCODE = '40P01'",
      () => upload(t.app, { token, fileName: 'dl2.jsonl', content: jsonl(data) }),
    );
    expect(res.statusCode).toBe(500);
    expect(t.logs.filter((l) => l.includes('retrying chunk transaction'))).toHaveLength(4);
    const batch = await db().ingestionBatch.findFirstOrThrow({ where: { organizationId: orgId } });
    expect(batch).toMatchObject({ status: 'failed', acceptedCount: 250 });
    expect(await committed(batch.id)).toBe(250);
  });
});

describe('D8 search treats %, _ and \\ as literal text', () => {
  it('matches backslashes literally and ordinary words as before', async () => {
    await upload(t.app, {
      token,
      fileName: 'd8.jsonl',
      content: jsonl([row('d8-path', 'Agent: the file is in C:\\temp\\exports.'), row('d8-tab', 'Agent: press tab then exports'), row('d8-other', 'Agent: shipped today')]),
    });
    const search = async (q: string) =>
      (await t.app.inject({ method: 'GET', url: `/v1/conversations?q=${encodeURIComponent(q)}`, headers: { authorization: `Bearer ${token}` } }))
        .json<{ items: Array<{ externalId: string }> }>()
        .items.map((c) => c.externalId)
        .sort();
    expect(await search('\\temp')).toEqual(['d8-path']);
    expect(await search('\\e')).toEqual(['d8-path']);
    expect(await search('exports')).toEqual(['d8-path', 'd8-tab']);
    expect(await search('SHIPPED')).toEqual(['d8-other']);
  });
});

describe('D14/PD5 masks via the API', () => {
  it('a conversation detail returns mask spans; literal placeholder text is kept and not marked', async () => {
    const res = await upload(t.app, {
      token,
      fileName: 'pd5.jsonl',
      content: jsonl([row('pd5-1', 'Customer: the form says [SSN] here and mine is 123-45-6789.', { product: 'Callback 415-555-0134' })]),
    });
    expect(res.json<UploadBody>().batch.redactions).toEqual({ SSN: 1, PHONE: 1 });
    const id = (await db().conversation.findFirstOrThrow({ where: { externalId: 'pd5-1' } })).id;
    const detail = await t.app.inject({ method: 'GET', url: `/v1/conversations/${id}`, headers: { authorization: `Bearer ${token}` } });
    const segment = detail.json<{ segments: Array<{ text: string; redactions: Array<{ type: string; start: number; end: number }> | null }> }>().segments[0]!;
    expect(segment.text).toBe('the form says [SSN] here and mine is [SSN].');
    expect(segment.redactions).toEqual([{ type: 'SSN', start: 37, end: 42 }]);
  });
});

describe('PD1/D15 rejections via the API', () => {
  it('a JSONL row with a duplicate key is rejected with duplicate_key', async () => {
    const content =
      '{"external_id":"pd1-1","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: a","transcript":"Agent: b"}\n' + jsonl([row('pd1-2')]);
    const res = await upload(t.app, { token, fileName: 'pd1.jsonl', content });
    const body = res.json<UploadBody & { rejectionsPreview: Array<{ code: string; field: string | null }> }>();
    expect(body.batch.counts).toMatchObject({ accepted: 1, rejected: 1 });
    expect(body.rejectionsPreview).toEqual([expect.objectContaining({ code: 'duplicate_key', field: 'transcript' })]);
  });

  it('a CSV row with invalid UTF-8 is rejected and nothing with U+FFFD is stored', async () => {
    const csv = Buffer.concat([
      Buffer.from('external_id,started_at,transcript\nd15-bad,2026-10-01T10:00:00Z,Agent: caf', 'utf8'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('\nd15-ok,2026-10-01T10:00:00Z,Agent: fine\n', 'utf8'),
    ]);
    const res = await upload(t.app, { token, fileName: 'd15.csv', content: csv });
    expect(res.json<UploadBody>().batch.counts).toMatchObject({ accepted: 1, rejected: 1 });
    const stored = await db().conversation.findMany({ where: { organizationId: orgId } });
    expect(stored.map((c) => c.externalId)).toEqual(['d15-ok']);
    expect(stored.every((c) => !c.transcriptText.includes('\uFFFD'))).toBe(true);
  });
});

describe('L2 PII-shaped external_id values are refused and never echoed', () => {
  const sensitive = ['4111111111111111', '5555-5555-5555-4444', '123-45-6789', '415-555-0134'];

  it('JSONL and CSV rows with such IDs are rejected; no response, table or log line contains them', async () => {
    const content = jsonl([...sensitive.map((id) => row(id)), row('l2-opaque-1')]);
    const csv = `external_id,started_at,transcript\n${sensitive.map((id) => `${id},2026-10-01T10:00:00Z,Agent: hi`).join('\n')}\nl2-opaque-2,2026-10-01T10:00:00Z,Agent: hi\n`;
    const responses = [
      await upload(t.app, { token, fileName: 'l2.jsonl', content }),
      await upload(t.app, { token, fileName: 'l2.csv', content: csv }),
    ];
    const bodies: string[] = [];
    for (const res of responses) {
      expect(res.statusCode).toBe(201);
      const body = res.json<UploadBody & { rejectionsPreview: Array<{ code: string; externalId: string | null; message: string }> }>();
      expect(body.batch.counts).toMatchObject({ accepted: 1, rejected: 4 });
      expect(body.rejectionsPreview.map((r) => [r.code, r.externalId])).toEqual(sensitive.map(() => ['invalid_external_id', null]));
      bodies.push(res.body);
      const rejections = await t.app.inject({ method: 'GET', url: `/v1/ingestion/batches/${body.batch.id}/rejections`, headers: { authorization: `Bearer ${token}` } });
      bodies.push(rejections.body);
      bodies.push((await t.app.inject({ method: 'GET', url: `/v1/ingestion/batches/${body.batch.id}`, headers: { authorization: `Bearer ${token}` } })).body);
    }
    bodies.push((await t.app.inject({ method: 'GET', url: '/v1/conversations', headers: { authorization: `Bearer ${token}` } })).body);
    const tables = await db().$queryRaw<Array<{ dump: string }>>`
      SELECT concat_ws(' ', (SELECT string_agg(row_to_json(c)::text, ' ') FROM conversations c),
                            (SELECT string_agg(row_to_json(r)::text, ' ') FROM ingestion_rejections r),
                            (SELECT string_agg(row_to_json(b)::text, ' ') FROM ingestion_batches b),
                            (SELECT string_agg(row_to_json(s)::text, ' ') FROM transcript_segments s)) AS dump`;
    const haystacks = [...bodies, tables[0]!.dump, t.logs.join('')];
    for (const id of sensitive) for (const text of haystacks) expect(text).not.toContain(id);
  });

  it('opaque IDs keep their deduplication semantics, including bare numeric ones', async () => {
    const content = jsonl([row('4155550134'), row('9111111111111111'), row('conv-l2-1')]);
    const first = await upload(t.app, { token, fileName: 'a.jsonl', content });
    const again = await upload(t.app, { token, fileName: 'a.jsonl', content });
    expect(first.json<UploadBody>().batch.counts).toMatchObject({ accepted: 3, duplicates: 0, rejected: 0 });
    expect(again.json<UploadBody>().batch.counts).toMatchObject({ accepted: 0, duplicates: 3, rejected: 0 });
    const changed = await upload(t.app, { token, fileName: 'b.jsonl', content: jsonl([row('4155550134', 'Agent: different text')]) });
    expect(changed.json<UploadBody>().batch.counts).toMatchObject({ accepted: 0, duplicates: 0, rejected: 1 });
  });
});

describe('L1 cross-turn masking through the API', () => {
  it('stored segments keep their speakers and spans; the card cannot be reassembled from the stored text', async () => {
    const res = await upload(t.app, {
      token,
      fileName: 'l1.jsonl',
      content: jsonl([row('l1-1', 'Customer: the card is 4111 1111\nAgent: go on\nCustomer: 1111 1111')]),
    });
    expect(res.statusCode).toBe(201);
    const conversation = await db().conversation.findFirstOrThrow({ where: { externalId: 'l1-1' }, include: { segments: { orderBy: { segmentIndex: 'asc' } } } });
    expect(conversation.transcriptText.replace(/\D/g, '')).not.toContain('41111111');
    expect(conversation.segments.map((s) => [s.speaker, s.text])).toEqual([
      ['customer', 'the card is [CARD]'],
      ['agent', 'go on'],
      ['customer', '[CARD]'],
    ]);
    expect(conversation.segments.map((s) => s.redactions)).toEqual([[{ type: 'CARD', start: 12, end: 18 }], [], [{ type: 'CARD', start: 0, end: 6 }]]);
    for (const s of conversation.segments) expect(conversation.transcriptText.slice(s.charStart, s.charEnd)).toBe(s.text);
  });
});

describe('Recovery identity: a shared first 64 KiB does not establish file identity', () => {
  const HEAD = 64 * 1024;
  const longRows = (prefix: string, n: number, variant = '') =>
    Array.from({ length: n }, (_, i) => row(`${prefix}-${i}`, `Agent: Hello caller ${i}, how can I help today?\nCustomer: I have a question about bill ${i}${variant}.`));

  it('two files with the same first 64 KiB but different later contents: the other file gets 409, the original recovers', async () => {
    const a = longRows('pf', 1000);
    const b = [...a.slice(0, 600), ...longRows('pf', 1000, ' (changed)').slice(600)];
    const contentA = jsonl(a);
    const contentB = jsonl(b);
    // Preconditions: same first 64 KiB (and more), different files.
    expect(Buffer.byteLength(jsonl(a.slice(0, 600)))).toBeGreaterThan(HEAD);
    expect(Buffer.from(contentA).subarray(0, HEAD).equals(Buffer.from(contentB).subarray(0, HEAD))).toBe(true);
    expect(contentA).not.toBe(contentB);

    const failed = await withFault("NEW.external_id = 'pf-900'", "RAISE EXCEPTION 'simulated failure'", () =>
      upload(t.app, { token, fileName: 'pf.jsonl', content: contentA, idempotencyKey: 'pf-key-0001' }),
    );
    expect(failed.statusCode).toBe(500);
    const interrupted = await batchByKey('pf-key-0001');
    expect(interrupted?.status).toBe('failed');
    expect(interrupted!.receivedBytes).toBeGreaterThan(Buffer.byteLength(jsonl(a.slice(0, 600))));

    const other = await upload(t.app, { token, fileName: 'pf.jsonl', content: contentB, idempotencyKey: 'pf-key-0001' });
    expect(other.statusCode).toBe(409);
    expect(other.json<ErrorBody>().error.code).toBe('idempotency_key_reused');
    expect(await db().conversation.count({ where: { transcriptText: { contains: '(changed)' } } })).toBe(0);

    const same = await upload(t.app, { token, fileName: 'pf.jsonl', content: contentA, idempotencyKey: 'pf-key-0001' });
    expect(same.statusCode).toBe(201);
    expect(same.json<UploadBody>().batch.retryOf).toBe(interrupted!.id);
    expect(await db().conversation.count({ where: { organizationId: orgId } })).toBe(1000);
  });

  it('when the failed attempt had the whole file, a longer file that starts with all of it gets 409', async () => {
    const data = rows('full', 300);
    data[279] = row('full-fault');
    const contentA = jsonl(data);
    const contentB = contentA + jsonl([row('full-extra')]);
    const failed = await withFault("NEW.external_id = 'full-fault'", "RAISE EXCEPTION 'simulated failure'", () =>
      upload(t.app, { token, fileName: 'full.jsonl', content: contentA, idempotencyKey: 'full-key-0001' }),
    );
    expect(failed.statusCode).toBe(500);
    const interrupted = await batchByKey('full-key-0001');
    expect(interrupted).toMatchObject({ status: 'failed', receivedBytes: Buffer.byteLength(contentA) });
    expect(interrupted?.fileSha256).not.toBeNull();
    const longer = await upload(t.app, { token, fileName: 'full.jsonl', content: contentB, idempotencyKey: 'full-key-0001' });
    expect(longer.statusCode).toBe(409);
    const same = await upload(t.app, { token, fileName: 'full.jsonl', content: contentA, idempotencyKey: 'full-key-0001' });
    expect(same.statusCode).toBe(201);
  });

  it('an upload interrupted mid-transfer: one changed character after 64 KiB but inside the received bytes gets 409', async () => {
    const port = await listen(t.app);
    const content = jsonl(longRows('mid', 1500));
    const sent = content.slice(0, 150_000);
    const slow = openUpload(port, token, 'mid-key-0001');
    await slow.write(sent);
    await waitFor(() => batchByKey('mid-key-0001'), (b) => (b?.acceptedCount ?? 0) >= 250);
    slow.abort();
    await slow.response;
    const interrupted = await waitFor(() => batchByKey('mid-key-0001'), (b) => b?.status === 'failed', 10_000);
    const received = interrupted!.receivedBytes;
    expect(received).toBeGreaterThan(HEAD + 2_000);
    expect(received).toBeLessThanOrEqual(Buffer.byteLength(content));

    // Change one character of a transcript that lies after the first 64 KiB but inside what was received.
    const at = content.indexOf('question about bill', HEAD + 500);
    expect(at).toBeGreaterThan(HEAD);
    expect(at + 30).toBeLessThan(received);
    const changed = `${content.slice(0, at)}Question${content.slice(at + 'question'.length)}`;
    expect(Buffer.from(changed).subarray(0, HEAD).equals(Buffer.from(content).subarray(0, HEAD))).toBe(true);

    const other = await upload(t.app, { token, fileName: 'slow.jsonl', content: changed, idempotencyKey: 'mid-key-0001' });
    expect(other.statusCode).toBe(409);
    const same = await upload(t.app, { token, fileName: 'slow.jsonl', content, idempotencyKey: 'mid-key-0001' });
    expect(same.statusCode).toBe(201);
    expect(same.json<UploadBody>().batch.retryOf).toBe(interrupted!.id);
    expect(await db().conversation.count({ where: { organizationId: orgId } })).toBe(1500);
  });
});
