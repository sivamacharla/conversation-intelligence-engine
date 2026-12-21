import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestApp,
  db,
  get,
  HARBOR,
  jsonl,
  login,
  multipartBody,
  resetData,
  row,
  smokeCsv,
  smokeJsonl,
  smokeLabels,
  smokeManifest,
  upload,
  type BatchJson,
  type TestApp,
} from './helpers';

let t: TestApp;
let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  t = await createTestApp();
  app = t.app;
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetData();
  token = await login(app, HARBOR.analyst);
});

const batchOf = (res: LightMyRequestResponse) => res.json<{ batch: BatchJson }>().batch;
const conversationCount = () => db().conversation.count();

describe('upload -> persist -> list', () => {
  it('ingests the committed smoke fixture with exactly the counts its manifest predicts', async () => {
    const res = await upload(app, { token, fileName: 'smoke-100.jsonl', content: smokeJsonl() });
    expect(res.statusCode).toBe(201);
    const batch = batchOf(res);
    const { expected } = smokeManifest();
    expect(batch.status).toBe('completed_with_errors');
    expect(batch.counts).toMatchObject({ totalRows: 100, accepted: expected.accepted, duplicates: expected.duplicates, rejected: expected.rejected });
    expect(await conversationCount()).toBe(expected.accepted);

    // Every rejection lands on the row and code the generator labelled.
    const rejections = await get(app, token, `/v1/ingestion/batches/${batch.id}/rejections?limit=100`);
    const got = rejections.json<{ items: Array<{ rowNumber: number; code: string }> }>().items.map((r) => [r.rowNumber, r.code]);
    const want = smokeLabels()
      .filter((l) => l.expected.startsWith('reject:'))
      .map((l) => [l.row, l.expected.slice('reject:'.length)]);
    expect(got).toEqual(want);

    const list = await get(app, token, `/v1/conversations?batchId=${batch.id}&limit=100`);
    expect(list.statusCode).toBe(200);
    expect(list.json<{ items: unknown[] }>().items).toHaveLength(expected.accepted);
  });

  it('treats the CSV rendering of the same data as duplicates (identical content hashes across formats)', async () => {
    await upload(app, { token, fileName: 'smoke-100.jsonl', content: smokeJsonl() });
    const res = await upload(app, { token, fileName: 'smoke-100.csv', content: smokeCsv() });
    expect(res.statusCode).toBe(201);
    const { expected } = smokeManifest();
    expect(batchOf(res).counts).toMatchObject({ accepted: 0, duplicates: expected.accepted + expected.duplicates, rejected: expected.rejected });
    expect(await conversationCount()).toBe(expected.accepted);
  });

  it('re-uploading the same file without a key creates a new batch but no new conversations', async () => {
    const first = batchOf(await upload(app, { token, fileName: 'a.jsonl', content: smokeJsonl() }));
    const second = batchOf(await upload(app, { token, fileName: 'a.jsonl', content: smokeJsonl() }));
    expect(second.id).not.toBe(first.id);
    expect(second.counts.accepted).toBe(0);
    expect(await conversationCount()).toBe(first.counts.accepted);
  });
});

describe('idempotency', () => {
  it('replays the original batch for a repeated Idempotency-Key', async () => {
    const first = await upload(app, { token, fileName: 'a.jsonl', content: smokeJsonl(), idempotencyKey: 'key-aaaa-0001' });
    const again = await upload(app, { token, fileName: 'a.jsonl', content: smokeJsonl(), idempotencyKey: 'key-aaaa-0001' });
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.json<{ replayed: boolean }>().replayed).toBe(true);
    expect(batchOf(again).id).toBe(batchOf(first).id);
    expect(await db().ingestionBatch.count()).toBe(1);
  });

  it('rejects a reused key with a different file', async () => {
    await upload(app, { token, fileName: 'a.jsonl', content: jsonl([row('k-1')]), idempotencyKey: 'key-bbbb-0001' });
    const res = await upload(app, { token, fileName: 'b.jsonl', content: jsonl([row('k-2')]), idempotencyKey: 'key-bbbb-0001' });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('idempotency_key_reused');
  });

  it('validates the key format', async () => {
    const res = await upload(app, { token, fileName: 'a.jsonl', content: jsonl([row('k-1')]), idempotencyKey: 'bad key!' });
    expect(res.statusCode).toBe(422);
  });

  it('two concurrent uploads with the same key create exactly one batch', async () => {
    const content = jsonl(Array.from({ length: 50 }, (_, i) => row(`same-key-${i}`)));
    const [a, b] = await Promise.all([
      upload(app, { token, fileName: 'a.jsonl', content, idempotencyKey: 'key-cccc-0001' }),
      upload(app, { token, fileName: 'a.jsonl', content, idempotencyKey: 'key-cccc-0001' }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    expect(batchOf(a).id).toBe(batchOf(b).id);
    expect(await db().ingestionBatch.count()).toBe(1);
  });
});

describe('duplicates and conflicts', () => {
  it('concurrent uploads of the same file never store a conversation twice', async () => {
    const content = jsonl(Array.from({ length: 300 }, (_, i) => row(`race-${i}`)));
    const results = await Promise.all([1, 2, 3].map(() => upload(app, { token, fileName: 'race.jsonl', content })));
    expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201]);
    const accepted = results.map((r) => batchOf(r).counts.accepted);
    const duplicates = results.map((r) => batchOf(r).counts.duplicates);
    expect(accepted.reduce((a, b) => a + b, 0)).toBe(300);
    expect(duplicates.reduce((a, b) => a + b, 0)).toBe(600);
    expect(await conversationCount()).toBe(300);
  });

  it('rejects a changed record that reuses a stored external_id and keeps the original', async () => {
    await upload(app, { token, fileName: 'a.jsonl', content: jsonl([row('conflict-1', 'Agent: Hi\nCustomer: Original text.')]) });
    const before = await db().conversation.findFirstOrThrow({ where: { externalId: 'conflict-1' } });
    const res = await upload(app, { token, fileName: 'b.jsonl', content: jsonl([row('conflict-1', 'Agent: Hi\nCustomer: Changed text.')]) });
    const batch = batchOf(res);
    expect(batch.counts).toMatchObject({ accepted: 0, duplicates: 0, rejected: 1 });
    const rejections = await get(app, token, `/v1/ingestion/batches/${batch.id}/rejections`);
    expect(rejections.json<{ items: Array<{ code: string }> }>().items[0]?.code).toBe('external_id_conflict');
    const after = await db().conversation.findFirstOrThrow({ where: { externalId: 'conflict-1' } });
    expect(after.contentHash).toBe(before.contentHash);
    expect(after.transcriptText).toContain('Original text.');
  });
});

describe('malformed input', () => {
  it('isolates bad rows: valid rows commit, each bad row is reported once without echoing its content', async () => {
    const content = [
      JSON.stringify(row('ok-1')),
      '{"external_id": "broken", ',
      '[1,2,3]',
      JSON.stringify(row('ok-2')),
      JSON.stringify({ external_id: 'no-time', transcript: 'Agent: hi' }),
      JSON.stringify(row('bad-time', undefined, { started_at: 'yesterday at noon' })),
      JSON.stringify(row('both', undefined, { segments: [{ speaker: 'Agent', text: 'hi' }] })),
      JSON.stringify(row('secret-row', 'Agent:\nCustomer:')),
    ].join('\n');
    const res = await upload(app, { token, fileName: 'mixed.jsonl', content });
    expect(res.statusCode).toBe(201);
    const batch = batchOf(res);
    expect(batch.counts).toMatchObject({ totalRows: 8, accepted: 2, rejected: 6 });
    const { items } = (await get(app, token, `/v1/ingestion/batches/${batch.id}/rejections`)).json<{
      items: Array<{ rowNumber: number; code: string; message: string }>;
    }>();
    expect(items.map((r) => [r.rowNumber, r.code])).toEqual([
      [2, 'malformed_json'],
      [3, 'not_an_object'],
      [5, 'missing_field'],
      [6, 'invalid_timestamp'],
      [7, 'ambiguous_transcript'],
      [8, 'empty_transcript'],
    ]);
    expect(JSON.stringify(items)).not.toContain('yesterday at noon');
  });

  it.each([
    ['binary content', 'data.jsonl', Buffer.from([0x7b, 0x00, 0x01, 0x02, 0xff]), 415, 'unsupported_media_type'],
    ['an audio file', 'call.mp3', Buffer.from('ID3\x03\x00\x00\x00'), 415, 'unsupported_media_type'],
    ['an unsupported extension', 'data.xlsx', Buffer.from('a,b\n1,2\n'), 415, 'unsupported_media_type'],
    ['an empty file', 'empty.jsonl', Buffer.alloc(0), 422, 'invalid_file'],
    ['a JSON array', 'data.json', Buffer.from('[{"a":1}]'), 415, 'unsupported_media_type'],
    ['a JSON array with a .jsonl name', 'data.jsonl', Buffer.from('[{"a":1}]'), 422, 'invalid_file'],
    ['a CSV without required columns', 'data.csv', Buffer.from('id,text\n1,hello\n'), 422, 'invalid_file'],
  ])('rejects %s as a whole-file error and records a failed batch', async (_label, fileName, content, status, code) => {
    const res = await upload(app, { token, fileName, content });
    expect(res.statusCode).toBe(status);
    const body = res.json<{ error: { code: string; requestId: string; details?: { batchId?: string } } }>();
    expect(body.error.code).toBe(code);
    expect(body.error.requestId).toBeTruthy();
    expect(await conversationCount()).toBe(0);
    const batchId = body.error.details?.batchId;
    expect(batchId).toBeTruthy();
    const batch = (await get(app, token, `/v1/ingestion/batches/${batchId}`)).json<BatchJson>();
    expect(batch.status).toBe('failed');
    expect(batch.error?.code).toBe(code);
  });

  it('requires multipart/form-data and a field named "file"', async () => {
    const json = await app.inject({
      method: 'POST',
      url: '/v1/ingestion/batches',
      headers: { authorization: `Bearer ${token}` },
      payload: { transcript: 'x' },
    });
    expect(json.statusCode).toBe(415);
    const wrongField = await upload(app, { token, fileName: 'a.jsonl', content: jsonl([row('w-1')]), field: 'upload' });
    expect(wrongField.statusCode).toBe(422);
    const boundary = 'cie-empty';
    const noFile = await app.inject({
      method: 'POST',
      url: '/v1/ingestion/batches',
      headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${boundary}--\r\n`,
    });
    expect(noFile.statusCode).toBe(422);
    expect(await db().conversation.count()).toBe(0);
  });

  it('handles CSV quoting, multiline fields and an unclosed quote', async () => {
    const csv = [
      'external_id,started_at,product,transcript',
      'csv-1,2026-10-01T10:00:00Z,"Home Internet","Agent: Hello, ""friend""\nCustomer: It is slow, very slow."',
      'csv-2,2026-10-01T11:00:00Z,Home Internet,"Agent: Hi\nCustomer: Fine',
    ].join('\n');
    const res = await upload(app, { token, fileName: 'q.csv', content: csv });
    expect(res.statusCode).toBe(201);
    expect(batchOf(res).counts).toMatchObject({ accepted: 1, rejected: 1 });
    const stored = await db().conversation.findFirstOrThrow({ where: { externalId: 'csv-1' } });
    expect(stored.transcriptText).toContain('Hello, "friend"');
  });
});

describe('limits', () => {
  let small: TestApp;
  let smallToken: string;
  beforeAll(async () => {
    small = await createTestApp({ INGEST_MAX_UPLOAD_BYTES: '4096', INGEST_MAX_ROWS: '5' });
  });
  afterAll(async () => {
    await small.app.close();
  });
  beforeEach(async () => {
    smallToken = await login(small.app, HARBOR.analyst);
  });

  it('stops an oversized upload with 413 and records the failed batch with partial progress', async () => {
    const content = jsonl(Array.from({ length: 4 }, (_, i) => row(`big-${i}`, `Agent: ${'word '.repeat(300)}\nCustomer: ok`)));
    expect(Buffer.byteLength(content)).toBeGreaterThan(4096);
    const res = await upload(small.app, { token: smallToken, fileName: 'big.jsonl', content });
    expect(res.statusCode).toBe(413);
    const body = res.json<{ error: { code: string; details: { batchId: string } } }>();
    expect(body.error.code).toBe('payload_too_large');
    const batch = await db().ingestionBatch.findUniqueOrThrow({ where: { id: body.error.details.batchId } });
    expect(batch.status).toBe('failed');
    expect(batch.errorCode).toBe('payload_too_large');
  });

  it('refuses a declared Content-Length far over the limit before creating any batch', async () => {
    const body = multipartBody('huge.jsonl', Buffer.alloc(200 * 1024, 0x61));
    const res = await small.app.inject({
      method: 'POST',
      url: '/v1/ingestion/batches',
      headers: { ...body.headers, authorization: `Bearer ${smallToken}` },
      payload: body.payload,
    });
    expect(res.statusCode).toBe(413);
    expect(await db().ingestionBatch.count()).toBe(0);
  });

  it('processes rows up to the row limit and reports the overflow once', async () => {
    const content = jsonl(Array.from({ length: 8 }, (_, i) => row(`lim-${i}`, 'Agent: a\nCustomer: b')));
    const res = await upload(small.app, { token: smallToken, fileName: 'rows.jsonl', content });
    expect(res.statusCode).toBe(201);
    const batch = batchOf(res);
    expect(batch.counts).toMatchObject({ totalRows: 8, accepted: 5, rejected: 3 });
    const { rejectionsPreview } = res.json<{ rejectionsPreview: Array<{ code: string }> }>();
    expect(rejectionsPreview.map((r) => r.code)).toEqual(['row_limit_exceeded']);
  });
});

describe('PII never leaves the redaction boundary', () => {
  it('stores, returns and logs none of the planted PII values', async () => {
    const res = await upload(app, { token, fileName: 'calls for pat@example.com.jsonl', content: smokeJsonl() });
    const batch = batchOf(res);
    expect(batch.fileName).not.toContain('pat@example.com');

    const planted = smokeLabels().flatMap((l) => l.planted_pii);
    expect(planted.length).toBeGreaterThan(10);

    const conversations = await db().conversation.findMany({ select: { transcriptText: true, preview: true, product: true, region: true, team: true } });
    const segments = await db().transcriptSegment.findMany({ select: { text: true, speakerLabel: true } });
    const rejections = await db().ingestionRejection.findMany({ select: { message: true, externalId: true, field: true } });
    const batches = await db().ingestionBatch.findMany({ select: { fileName: true, errorMessage: true } });
    const stored = JSON.stringify([conversations, segments, rejections, batches]);

    const ids = (await db().conversation.findMany({ select: { id: true }, take: 100 })).map((c) => c.id);
    const details = await Promise.all(ids.map((id) => get(app, token, `/v1/conversations/${id}`)));
    const responses = details.map((d) => d.body).join('\n');
    const logs = t.logs.join('');

    for (const value of planted) {
      expect(stored, 'database').not.toContain(value);
      expect(responses, 'API responses').not.toContain(value);
      expect(logs, 'logs').not.toContain(value);
    }
    expect(stored).toContain('[EMAIL]');
    expect(stored).toContain('[CARD]');
    expect(logs).not.toContain(token);
    // Logs carry request metadata, never transcript text.
    expect(logs).not.toContain('Thank you for calling Harborview Connect');
  });
});
