/** Uploads through S3 instead of a folder, on real PostgreSQL: what is stored where, who may touch it, and what happens when S3 does not cooperate. */
import { createHash, randomUUID } from 'node:crypto';
import { deleteOrganization, runAudioJob, runIngestionJob, setSpendingLimits, spendingSummary, sweepStoredFiles, type SeededTenant } from '@cie/db';
import { DEFAULT_LIMITS } from '@cie/ingestion';
import { S3Store, uploadKey } from '@cie/storage';
import { FakeS3 } from '@cie/storage/testing';
import { MockTranscription, toneWav, type TranscriptionProvider } from '@cie/transcription';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CEDAR, createTestApp, db, get, HARBOR, jsonl, login, multipartBody, resetData, row } from './helpers';

const s3 = new FakeS3();
let store: S3Store;
let app: FastifyInstance;
let logs: string[];
let harbor: SeededTenant;
let cedar: SeededTenant;
let analyst: string;

beforeAll(async () => {
  await s3.start();
  process.env.AWS_ACCESS_KEY_ID = 'test';
  process.env.AWS_SECRET_ACCESS_KEY = 'test';
  ({ app, logs } = await createTestApp({ STORAGE_DRIVER: 's3', S3_BUCKET: 'uploads', S3_REGION: 'us-east-1', S3_ENDPOINT: s3.url, S3_FORCE_PATH_STYLE: 'true' }));
  store = new S3Store({ bucket: 'uploads', region: 'us-east-1', endpoint: s3.url, forcePathStyle: true, maxAttempts: 1 });
});
beforeEach(async () => {
  const t = await resetData();
  harbor = t.harborview!;
  cedar = t['cedar-ridge']!;
  s3.reset();
  analyst = await login(app, HARBOR.analyst);
});
afterAll(async () => {
  await app.close();
  await s3.stop();
});

const org = () => harbor.organizationId;
const keys = () => [...s3.objects.keys()].sort();
async function send(content: Buffer | string, name = 'calls.jsonl', token = analyst, fields: Record<string, string> = {}) {
  const audio = name.endsWith('.wav');
  const b = multipartBody(name, content);
  const boundary = /boundary=(.+)$/.exec(b.headers['content-type'])![1]!;
  const extra = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
  return app.inject({ method: 'POST', url: audio ? '/v1/audio/jobs' : '/v1/ingestion/jobs', payload: Buffer.concat([Buffer.from(extra), b.payload]), headers: { ...b.headers, authorization: `Bearer ${token}` } });
}
const idOf = (r: { json: <T>() => T }) => r.json<{ job: { id: string } }>().job.id;
const work = (id: string) => runIngestionJob(db(), org(), id, DEFAULT_LIMITS, { store });
const job = (id: string) => db().ingestionJob.findUniqueOrThrow({ where: { id } });
const wav = toneWav({ durationMs: 4_000, tones: [{ channel: 0, startMs: 0, endMs: 1_500 }, { channel: 1, startMs: 2_000, endMs: 3_500 }] });
const startedAt = '2026-11-20T10:00:00.000Z';

describe('an upload', () => {
  it('is stored under its organization with a random name, processed from there, and removed', async () => {
    const res = await send(jsonl([row('a'), row('b')]), 'calls of Jordan Lee.jsonl');
    expect(res.statusCode).toBe(202);
    expect(keys()).toHaveLength(1);
    expect(keys()[0]).toMatch(new RegExp(`^org/${org()}/[0-9a-f-]{36}\\.upload$`));
    expect(res.body).not.toContain('org/');
    expect(await work(idOf(res))).toBe('completed');
    expect(await db().conversation.count({ where: { organizationId: org() } })).toBe(2);
    expect(keys()).toEqual([]);
  });
  it('sent twice at once is kept once: the second copy is removed, not the first', async () => {
    const [a, b] = await Promise.all([send(wav, 'call.wav', analyst, { startedAt }), send(wav, 'call.wav', analyst, { startedAt })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 202]);
    expect(idOf(a)).toBe(idOf(b));
    expect(keys()).toEqual([(await db().audioJob.findFirstOrThrow()).storagePath]);
    expect(await runAudioJob(db(), org(), idOf(a), 'w', new MockTranscription(), { ingest: DEFAULT_LIMITS, store })).toBe('completed');
    expect(keys()).toEqual([]);
  });
  it('is removed when it is cancelled while waiting, and when it is not what it claims to be', async () => {
    const id = idOf(await send(jsonl([row('a')])));
    expect((await app.inject({ method: 'POST', url: `/v1/ingestion/jobs/${id}/cancel`, headers: { authorization: `Bearer ${analyst}` } })).statusCode).toBe(200);
    expect((await send('not audio at all', 'call.wav', analyst, { startedAt })).statusCode).toBe(415);
    expect((await send('')).statusCode).toBe(422);
    expect(keys()).toEqual([]);
  });
  it('of one organization is out of reach for another', async () => {
    const id = idOf(await send(jsonl([row('a')])));
    const stranger = await login(app, CEDAR.analyst);
    expect((await get(app, stranger, `/v1/ingestion/jobs/${id}`)).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/v1/ingestion/jobs/${id}/cancel`, headers: { authorization: `Bearer ${stranger}` } })).statusCode).toBe(404);
    expect(keys()).toHaveLength(1);
  });
});

describe('S3 is in trouble', () => {
  it('during an upload: 503, no job, nothing kept, and no bucket name in the answer or the log', async () => {
    s3.faults = [{ on: (k) => k.startsWith('PUT') || k.startsWith('POST'), status: 503, code: 'ServiceUnavailable' }];
    const res = await send(jsonl([row('a')]));
    expect([res.statusCode, res.json<{ error: { code: string } }>().error.code]).toEqual([503, 'service_unavailable']);
    expect(await db().ingestionJob.count()).toBe(0);
    expect(keys()).toEqual([]);
    expect(res.body + logs.join('')).not.toContain('secret-bucket-name');
    expect(logs.join('')).toContain('"code":"ServiceUnavailable"');
  });
  it('credentials expired or access denied while processing: the job waits and finishes later', async () => {
    const id = idOf(await send(jsonl([row('a')])));
    for (const [status, code] of [[400, 'ExpiredToken'], [403, 'AccessDenied'], [503, 'SlowDown']] as const) {
      s3.faults = [{ on: (k) => k === 'GET object', status, code }];
      expect(await work(id), code).toBe('retry');
      expect(await job(id)).toMatchObject({ status: 'queued', errorCode: 'storage_unavailable' });
    }
    s3.faults = [];
    expect(keys()).toHaveLength(1);
    expect(await work(id)).toBe('completed');
  });
  it('a connection that breaks off while reading stores nothing twice and loses nothing', async () => {
    const id = idOf(await send(jsonl(Array.from({ length: 3_000 }, (_, i) => row(`r-${i}`)))));
    let reads = 0;
    // The first read checks the checksum; the second one, which feeds the parser, breaks.
    s3.faults = [{ on: (k) => k === 'GET object' && ++reads === 2, drop: true }];
    expect(await work(id)).toBe('retry');
    expect(await work(id)).toBe('completed');
    expect(await db().conversation.count({ where: { organizationId: org() } })).toBe(3_000);
  });
  it('bytes that are not the ones uploaded are never processed or paid for', async () => {
    const id = idOf(await send(jsonl([row('a')])));
    s3.faults = [{ on: (k) => k === 'GET object', corrupt: true }];
    expect([await work(id), await work(id), await work(id)]).toEqual(['retry', 'retry', 'failed']);
    expect(await job(id)).toMatchObject({ errorCode: 'upload_damaged' });
    expect(await db().conversation.count()).toBe(0);

    await setSpendingLimits(db(), org(), Object.values(harbor.users)[0]!.userId, { dailyCostUsd: 5, monthlyCostUsd: 5 });
    s3.faults = [];
    const audio = idOf(await send(wav, 'call.wav', analyst, { startedAt }));
    s3.faults = [{ on: (k) => k === 'GET object', corrupt: true }];
    let calls = 0;
    const paid: TranscriptionProvider = { name: 'openai', model: 'stt', pricePerMinuteUsd: 1, transcribe: (r) => (calls++, new MockTranscription().transcribe(r)) };
    expect(await runAudioJob(db(), org(), audio, 'w', paid, { ingest: DEFAULT_LIMITS, store })).toBe('retry');
    expect([calls, (await spendingSummary(db(), org())).day.costUsd]).toEqual([0, 0]);
  });
  it('the API stays in service and says that storage is away', async () => {
    const fresh = await createTestApp({ STORAGE_DRIVER: 's3', S3_BUCKET: 'uploads', S3_REGION: 'us-east-1', S3_ENDPOINT: 'http://127.0.0.1:9', S3_FORCE_PATH_STYLE: 'true' });
    try {
      const res = await fresh.app.inject({ url: '/health/ready' });
      expect([res.statusCode, res.json()]).toEqual([200, { status: 'ready', checks: { database: 'ok', storage: 'unavailable' } }]);
    } finally {
      await fresh.app.close();
    }
    expect((await app.inject({ url: '/health/ready' })).json()).toMatchObject({ checks: { storage: 'ok' } });
  });
});

describe('a job row that names another organization\'s upload', () => {
  it('reads nothing, stores nothing and leaves the upload alone', async () => {
    const content = jsonl([row('theirs')]);
    const theirs = uploadKey(cedar.organizationId);
    s3.objects.set(theirs, { data: Buffer.from(content), modified: new Date() });
    const sha256 = createHash('sha256').update(content).digest('hex');
    const id = randomUUID();
    await db().ingestionJob.create({ data: { id, organizationId: org(), userId: Object.values(harbor.users)[0]!.userId, status: 'queued', byteSize: 10n, sha256, storagePath: theirs } });
    expect(await work(id)).toBe('failed');
    expect(await job(id)).toMatchObject({ errorCode: 'upload_foreign' });
    const audioId = randomUUID();
    await db().audioJob.create({ data: { id: audioId, organizationId: org(), userId: Object.values(harbor.users)[0]!.userId, status: 'queued', format: 'wav', byteSize: 10n, sha256, storagePath: theirs, metadata: { startedAt } } });
    expect(await runAudioJob(db(), org(), audioId, 'w', new MockTranscription(), { ingest: DEFAULT_LIMITS, store })).toBe('failed');
    expect(keys()).toEqual([theirs]);
    expect(await db().conversation.count()).toBe(0);
    expect(s3.seen).not.toContain('GET object');
  });
});

describe('cleaning up', () => {
  it('removes what nothing needs, on every page of the listing, and keeps what is waiting or new', async () => {
    const waiting = idOf(await send(jsonl([row('w')])));
    const { storagePath } = await job(waiting);
    const old = new Date(Date.now() - 3 * 3_600_000);
    s3.objects.get(storagePath)!.modified = old;
    const orphans = Array.from({ length: 5 }, (_, i) => uploadKey(i % 2 ? org() : cedar.organizationId));
    for (const k of orphans) s3.objects.set(k, { data: Buffer.from('x'), modified: old });
    const arriving = uploadKey(org());
    s3.objects.set(arriving, { data: Buffer.from('x'), modified: new Date() });
    s3.objects.set('reports/2026.csv', { data: Buffer.from('not an upload'), modified: old });
    expect(await sweepStoredFiles(db(), store)).toBe(5);
    expect(keys()).toEqual([storagePath, arriving, 'reports/2026.csv'].sort());
  });
  it('deleting an organization removes its uploads and nobody else\'s', async () => {
    await send(jsonl([row('w')]));
    const theirs = uploadKey(cedar.organizationId);
    s3.objects.set(theirs, { data: Buffer.from('x'), modified: new Date() });
    const { storagePaths } = await deleteOrganization(db(), org(), 'harborview');
    expect(storagePaths).toHaveLength(1);
    await store.delete(storagePaths[0]!);
    expect(keys()).toEqual([theirs]);
  });
});
