/** Phase 6 and 12: the job routes the web app uses: listing, progress, cancelling, recordings, and who may see them. */
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AudioJobDto, IngestionJobDto } from '@cie/contracts';
import { MAX_PENDING_AUDIO_JOBS, runAudioJob, runIngestionJob, type SeededTenant } from '@cie/db';
import { DEFAULT_LIMITS } from '@cie/ingestion';
import { LocalStore } from '@cie/storage';
import { framesMp3, MockTranscription, toneWav } from '@cie/transcription';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CEDAR, createTestApp, db, get, HARBOR, jsonl, login, resetData, row } from './helpers';

const storage = mkdtempSync(join(tmpdir(), 'cie-bg-'));
let app: FastifyInstance;
let harbor: SeededTenant;
const token: Record<'analyst' | 'viewer' | 'other', string> = { analyst: '', viewer: '', other: '' };
/** Every file below the storage folder, half-written ones included. */
const stored = () => readdirSync(storage, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
const store = new LocalStore(storage);

/** Fields first, then the file, as the web app sends them. */
function form(fileName: string, content: Buffer, fields: Record<string, string> = {}) {
  const b = 'cie-test-boundary';
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  return { payload: Buffer.concat([...parts, Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`), content, Buffer.from(`\r\n--${b}--\r\n`)]), type: `multipart/form-data; boundary=${b}` };
}
function send(url: string, who: string, fileName: string, content: Buffer, fields?: Record<string, string>) {
  const f = form(fileName, content, fields);
  return app.inject({ method: 'POST', url, payload: f.payload, headers: { 'content-type': f.type, authorization: `Bearer ${who}` } });
}
const post = (url: string, who: string) => app.inject({ method: 'POST', url, payload: {}, headers: { authorization: `Bearer ${who}` } });
const at = { startedAt: '2026-11-20T10:00:00.000Z' };
const wav = (seed = 0) => toneWav({ durationMs: 4_000 + seed * 20, tones: [{ channel: 0, startMs: 0, endMs: 1_500 }, { channel: 1, startMs: 1_800, endMs: 3_500 }] });
const audio = (content = wav(), name = 'call.wav', fields: Record<string, string> = at, who = token.analyst) => send('/v1/audio/jobs', who, name, content, fields);

beforeAll(async () => {
  app = (await createTestApp({ INGEST_STORAGE_DIR: storage, AUDIO_MAX_UPLOAD_BYTES: '2000000' })).app;
});
beforeEach(async () => {
  harbor = (await resetData()).harborview!;
  token.analyst = await login(app, HARBOR.analyst);
  token.viewer = await login(app, HARBOR.viewer);
  token.other = await login(app, CEDAR.analyst);
});
afterAll(() => app.close());

describe('recordings', () => {
  it('upload, list, transcribe, open; the same recording again is the same job', async () => {
    const res = await audio(wav(), 'call.wav', { ...at, product: 'Mobile Plans' });
    expect(res.statusCode).toBe(202);
    expect(res.body).not.toContain('storagePath');
    const job = AudioJobDto.parse(res.json<{ job: unknown }>().job);
    expect(job).toMatchObject({ status: 'queued', format: 'wav', conversationId: null });
    const again = await audio(wav(), 'renamed.wav');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ duplicate: true, job: { id: job.id } });
    expect(stored()).toBe(1);

    expect(await runAudioJob(db(), harbor.organizationId, job.id, 'w', new MockTranscription(), { store, ingest: DEFAULT_LIMITS })).toBe('completed');
    const list = (await get(app, token.viewer, '/v1/audio/jobs')).json<{ items: AudioJobDto[]; maxBytes: number; extensions: string[] }>();
    expect(list).toMatchObject({ maxBytes: 2_000_000, extensions: ['.wav', '.mp3'], items: [{ id: job.id, status: 'completed', provider: 'mock' }] });
    const conversation = (await get(app, token.viewer, `/v1/conversations/${list.items[0]!.conversationId}`)).json<{ product: string; segments: unknown[] }>();
    expect(conversation.product).toBe('Mobile Plans');
    expect(conversation.segments.length).toBeGreaterThan(0);
    expect(stored()).toBe(0);
  });

  it.each([
    ['text named .wav', () => audio(Buffer.from('not audio at all, just text'.repeat(20))), 415, 'unsupported_format'],
    ['an MP3 named .wav', () => audio(framesMp3(50)), 415, 'extension_mismatch'],
    ['another file type', () => audio(wav(), 'call.exe'), 415, null],
    ['an empty file', () => audio(Buffer.alloc(0)), 422, null],
    ['too large', () => audio(Buffer.concat([wav(), Buffer.alloc(2_000_000)])), 413, null],
    ['no date', () => audio(wav(), 'call.wav', {}), 422, null],
    ['an unknown field', () => audio(wav(), 'call.wav', { ...at, organizationId: 'x' }), 422, null],
  ])('refuses %s and keeps no file', async (_name, make, status, reason) => {
    const res = await make();
    expect(res.statusCode, res.body).toBe(status);
    if (reason) expect(res.json()).toMatchObject({ error: { details: { reason } } });
    expect(stored()).toBe(0);
    expect(await db().audioJob.count()).toBe(0);
  });

  it('is cancelled while it waits, removes the file, and cannot be cancelled twice as something else', async () => {
    const { job } = (await audio()).json<{ job: AudioJobDto }>();
    const path = join(storage, (await db().audioJob.findUniqueOrThrow({ where: { id: job.id } })).storagePath);
    expect((await post(`/v1/audio/jobs/${job.id}/cancel`, token.viewer)).statusCode).toBe(403);
    expect((await post(`/v1/audio/jobs/${job.id}/cancel`, token.other)).statusCode).toBe(404);
    expect(existsSync(path)).toBe(true);
    expect((await post(`/v1/audio/jobs/${job.id}/cancel`, token.analyst)).json()).toMatchObject({ status: 'cancelled' });
    expect(existsSync(path)).toBe(false);
    expect(await runAudioJob(db(), harbor.organizationId, job.id, 'w', new MockTranscription(), { store, ingest: DEFAULT_LIMITS })).toBe('skipped');
    // Cancelled is not done: the same recording may be submitted again.
    expect((await audio()).statusCode).toBe(202);
  });

  it('a full queue answers 429 and stores nothing more; other organizations are not affected', async () => {
    for (let i = 0; i < MAX_PENDING_AUDIO_JOBS; i++) expect((await audio(wav(i + 1))).statusCode).toBe(202);
    const files = stored();
    expect((await audio(wav(99))).statusCode).toBe(429);
    expect(stored()).toBe(files);
    expect((await audio(wav(99), 'call.wav', at, token.other)).statusCode).toBe(202);
    for (const j of await db().audioJob.findMany()) await post(`/v1/audio/jobs/${j.id}/cancel`, j.organizationId === harbor.organizationId ? token.analyst : token.other);
  });

  it('nobody sees another organization’s recordings, and viewers cannot upload', async () => {
    const { job } = (await audio()).json<{ job: AudioJobDto }>();
    expect((await get(app, token.other, '/v1/audio/jobs')).json()).toMatchObject({ items: [] });
    expect((await get(app, token.other, `/v1/audio/jobs/${job.id}`)).statusCode).toBe(404);
    expect((await get(app, token.viewer, `/v1/audio/jobs/${job.id}`)).statusCode).toBe(200);
    expect((await audio(wav(5), 'call.wav', at, token.viewer)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/v1/audio/jobs' })).statusCode).toBe(401);
    await post(`/v1/audio/jobs/${job.id}/cancel`, token.analyst);
  });
});

describe('transcript jobs', () => {
  const file = (n: number) => Buffer.from(jsonl(Array.from({ length: 4 }, (_, i) => row(`bg-${n}-${i}`))));
  const submit = async (n: number) => (await send('/v1/ingestion/jobs', token.analyst, `f${n}.jsonl`, file(n))).json<{ job: IngestionJobDto }>().job;

  it('are listed newest first with progress, and only for their organization', async () => {
    const [a, b] = [await submit(1), await submit(2)];
    await runIngestionJob(db(), harbor.organizationId, a.id, DEFAULT_LIMITS, { store });
    const { items } = (await get(app, token.viewer, '/v1/ingestion/jobs')).json<{ items: unknown[] }>();
    expect(items.map((i) => IngestionJobDto.parse(i)).map((j) => [j.id, j.status, j.processedBytes === j.byteSize])).toEqual([[b.id, 'queued', false], [a.id, 'completed', true]]);
    expect((await get(app, token.other, '/v1/ingestion/jobs')).json()).toEqual({ items: [] });
  });

  it('are cancelled while waiting; a finished one answers 409', async () => {
    const [a, b] = [await submit(3), await submit(4)];
    expect((await post(`/v1/ingestion/jobs/${a.id}/cancel`, token.viewer)).statusCode).toBe(403);
    expect((await post(`/v1/ingestion/jobs/${a.id}/cancel`, token.other)).statusCode).toBe(404);
    expect((await post(`/v1/ingestion/jobs/${a.id}/cancel`, token.analyst)).json()).toMatchObject({ status: 'cancelled' });
    expect(await runIngestionJob(db(), harbor.organizationId, a.id, DEFAULT_LIMITS, { store })).toBe('skipped');
    await runIngestionJob(db(), harbor.organizationId, b.id, DEFAULT_LIMITS, { store });
    expect((await post(`/v1/ingestion/jobs/${b.id}/cancel`, token.analyst)).statusCode).toBe(409);
    expect(await db().conversation.count({ where: { externalId: { startsWith: 'bg-3' } } })).toBe(0);
  });
});
