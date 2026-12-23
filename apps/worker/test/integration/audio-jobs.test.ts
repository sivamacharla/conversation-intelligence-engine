/** Phase 6: recordings through the real queue and worker: privacy, duplicates, cancellation, crashes, spending. */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cancelAudioJob, cancelIngestionJob, createAudioJob, createIngestionJob, getAudioJob, getIngestionJob, MAX_PENDING_AUDIO_JOBS, reconcileAudioJobs, runAudioJob, runIngestionJob, setSpendingLimits, spendingSummary, WorkerCrash, type SeededTenant } from '@cie/db';
import { DEFAULT_LIMITS } from '@cie/ingestion';
import { framesMp3, MockTranscription, toneWav, TranscriptionError, type TranscriptionProvider } from '@cie/transcription';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearPrefix, db, resetData, startTestWorker, testConfig, waitFor, type TestWorker } from './helpers';

let dir: string;
let harbor: SeededTenant;
const workers: TestWorker[] = [];
const user = (role: string) => Object.values(harbor.users).find((u) => u.role === role)!.userId;
const start = async (options: Parameters<typeof startTestWorker>[1] = {}, env: Record<string, string> = {}) => {
  const w = await startTestWorker(testConfig({ INGEST_STORAGE_DIR: dir, ...env }), options);
  workers.push(w);
  return w;
};
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cie-audio-'));
  harbor = (await resetData()).harborview!;
});
afterEach(async () => {
  for (const w of workers.splice(0)) {
    await w.stop();
    await clearPrefix(w.config.QUEUE_PREFIX);
  }
});
afterAll(async () => {
  await db().$disconnect();
});

/** Two channels, with the customer starting before the agent has finished. */
const recording = (seed = 0) => toneWav({ durationMs: 12_000 + seed * 20, tones: [0, 1, 2, 3, 4, 5].map((i) => ({ channel: i % 2, startMs: i * 1_900, endMs: i * 1_900 + (i === 2 ? 2_200 : 1_500) })) });
async function submit(audio: Buffer, fileName = 'call.wav', metadata: Record<string, string> = {}) {
  const storagePath = join(dir, `${crypto.randomUUID()}.upload`);
  writeFileSync(storagePath, audio);
  return createAudioJob(db(), { organizationId: harbor.organizationId, userId: user('analyst'), fileName, format: fileName.endsWith('.mp3') ? 'mp3' : 'wav', byteSize: audio.length || 1, sha256: createHash('sha256').update(audio).digest('hex'), storagePath, metadata: { startedAt: '2026-11-20T10:00:00.000Z', ...metadata } });
}
const run = (id: string, provider: TranscriptionProvider = new MockTranscription(), options: Partial<Parameters<typeof runAudioJob>[5]> = {}) => runAudioJob(db(), harbor.organizationId, id, 'w', provider, { ingest: DEFAULT_LIMITS, ...options });
const get = async (id: string) => (await getAudioJob(db(), harbor.organizationId, id))!;

describe('a recording becomes a conversation', () => {
  it('through the queue: speakers, times, overlap and confidence are kept, personal data is masked first, the file is removed', async () => {
    const { job } = await submit(recording(), 'call for 415-555-0199.wav', { product: 'Mobile Plans', region: 'West' });
    const w = await start();
    await waitFor('transcription', async () => (await get(job.id)).status === 'completed');
    const done = await get(job.id);
    expect(done).toMatchObject({ provider: 'mock', model: 'mock-transcript-v1', durationMs: 12_000, attempts: 1 });
    const c = await db().conversation.findUniqueOrThrow({ where: { id: done.conversationId! }, include: { segments: { orderBy: { segmentIndex: 'asc' } } } });
    expect(c).toMatchObject({ channel: 'voice', product: 'Mobile Plans', region: 'West' });
    expect(c.segments.map((s) => s.speaker)).toEqual(['agent', 'customer', 'agent', 'customer', 'agent', 'customer']);
    expect(c.segments[1]).toMatchObject({ startMs: 1_900, endMs: 3_400 });
    expect(c.segments.map((s) => s.overlaps)).toEqual([false, false, true, true, false, false]);
    expect(c.segments[0]!.confidence).toBeCloseTo(0.9);
    // The mock's customer says a phone number. It must not exist anywhere outside the worker's memory.
    const stored = JSON.stringify(await Promise.all([db().audioJob.findMany(), db().conversation.findMany(), db().transcriptSegment.findMany(), db().outboxEvent.findMany(), db().ingestionBatch.findMany()]), (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v));
    expect(stored + w.logs.join('')).not.toMatch(/415-555-01/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('the same recording is transcribed once, however often and however concurrently it is sent', async () => {
    const audio = recording(1);
    const sent = await Promise.all(Array.from({ length: 6 }, () => submit(audio)));
    expect(new Set(sent.map((s) => s.job.id)).size).toBe(1);
    expect(sent.filter((s) => !s.duplicate)).toHaveLength(1);
    expect(await run(sent[0]!.job.id)).toBe('completed');
    expect(await submit(audio)).toMatchObject({ duplicate: true, job: { status: 'completed' } });
    expect(await db().conversation.count()).toBe(1);
  });

  it('another organization with the same recording is not told about it', async () => {
    await submit(recording(2));
    const other = (await db().organization.findUniqueOrThrow({ where: { slug: 'cedar-ridge' } })).id;
    expect(await getAudioJob(db(), other, (await db().audioJob.findFirstOrThrow()).id)).toBeNull();
    await expect(cancelAudioJob(db(), other, (await db().audioJob.findFirstOrThrow()).id)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('recordings that cannot be used fail once, with a reason, and are deleted', () => {
  it.each<[string, Buffer, string, string]>([
    ['silence', toneWav({ durationMs: 3_000, tones: [] }), 'a.wav', 'transcription_no_speech'],
    ['a WAV cut off mid-upload', recording().subarray(0, 30_000), 'a.wav', 'corrupted_audio'],
    ['an MP3 that is mostly garbage', Buffer.concat([framesMp3(500), Buffer.alloc(100_000, 3)]), 'a.mp3', 'corrupted_audio'],
    ['content that does not match its name', framesMp3(2_000), 'a.wav', 'extension_mismatch'],
  ])('%s', async (_n, audio, name, code) => {
    const { job } = await submit(audio, name);
    expect(await run(job.id)).toBe('failed');
    expect(await get(job.id)).toMatchObject({ status: 'failed', errorCode: code, attempts: 1 });
    expect(readdirSync(dir)).toEqual([]);
    expect(await db().conversation.count()).toBe(0);
    // A failed recording can be sent again.
    expect((await submit(audio, name)).duplicate).toBe(false);
    await db().audioJob.deleteMany();
  });
});

describe('failures, cancellation and crashes', () => {
  it('a busy provider is retried, three times at most', async () => {
    const flaky = new MockTranscription({ fail: (n) => (n < 3 ? 'unavailable' : null) });
    const { job } = await submit(recording(3));
    expect([await run(job.id, flaky), await run(job.id, flaky), await run(job.id, flaky)]).toEqual(['retry', 'retry', 'completed']);
    const down = new MockTranscription({ fail: () => 'rate_limited' });
    const second = (await submit(recording(4))).job.id;
    expect([await run(second, down), await run(second, down), await run(second, down), await run(second, down)]).toEqual(['retry', 'retry', 'failed', 'skipped']);
    expect(await get(second)).toMatchObject({ errorCode: 'transcription_rate_limited' });
  });

  it('a waiting recording is cancelled at once; a running one stops its provider call', async () => {
    const waiting = (await submit(recording(5))).job.id;
    expect((await cancelAudioJob(db(), harbor.organizationId, waiting)).status).toBe('cancelled');
    expect(await run(waiting)).toBe('skipped');
    const running = (await submit(recording(6))).job.id;
    const outcome = run(running, new MockTranscription({ delayMs: 30_000 }), { heartbeatMs: 100 });
    await waitFor('start', async () => (await get(running)).status === 'running');
    expect((await cancelAudioJob(db(), harbor.organizationId, running)).cancelRequested).toBe(true);
    expect(await outcome).toBe('cancelled');
    expect(await db().conversation.count()).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
    await expect(cancelAudioJob(db(), harbor.organizationId, running)).resolves.toMatchObject({ status: 'cancelled' });
  });

  it.each(['claimed', 'transcribed', 'ingested'] as const)('a worker that dies after "%s": one conversation in the end, and no second transcription once it is stored', async (step) => {
    const { job } = await submit(recording(7));
    let calls = 0;
    const counting: TranscriptionProvider = { name: 'mock', model: 'm', pricePerMinuteUsd: null, transcribe: (r) => (calls++, new MockTranscription().transcribe(r)) };
    await expect(run(job.id, counting, { onStep: (s) => { if (s === step) throw new WorkerCrash('killed'); } })).rejects.toBeInstanceOf(WorkerCrash);
    expect((await get(job.id)).status).toBe('running');
    expect(await reconcileAudioJobs(db(), { staleAfterMs: 60_000 })).toMatchObject({ requeued: 0 });
    await db().$executeRaw`UPDATE audio_jobs SET lease_expires_at = now() - interval '1 second'`;
    expect(await reconcileAudioJobs(db(), { staleAfterMs: 60_000 })).toMatchObject({ requeued: 1 });
    expect(await run(job.id, counting)).toBe('completed');
    expect(await db().conversation.count()).toBe(1);
    expect(calls).toBe(step === 'claimed' ? 1 : step === 'transcribed' ? 2 : 1);
  });

  it('a recording that kills every worker stops after three attempts', async () => {
    const { job } = await submit(recording(8));
    for (let i = 0; i < 5; i++) {
      await run(job.id, undefined, { onStep: () => { throw new WorkerCrash('killed'); } }).catch(() => undefined);
      await db().$executeRaw`UPDATE audio_jobs SET lease_expires_at = now() - interval '1 second' WHERE status = 'running'`;
      await reconcileAudioJobs(db(), { staleAfterMs: 60_000 });
    }
    expect(await get(job.id)).toMatchObject({ status: 'failed', attempts: 3, errorCode: 'attempts_exhausted' });
  });

  it('a worker shutting down hands the recording back without using up an attempt', async () => {
    const { job } = await submit(recording(9));
    const shutdown = new AbortController();
    const outcome = run(job.id, new MockTranscription({ delayMs: 30_000 }), { shutdown: shutdown.signal });
    await waitFor('start', async () => (await get(job.id)).status === 'running');
    shutdown.abort();
    expect(await outcome).toBe('retry');
    expect(await get(job.id)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it(`at most ${MAX_PENDING_AUDIO_JOBS} recordings wait per organization, under concurrency`, async () => {
    const r = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => submit(recording(20 + i))));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(MAX_PENDING_AUDIO_JOBS);
  });
});

describe('paid transcription', () => {
  const paid = (transcribe: TranscriptionProvider['transcribe'] = (r) => new MockTranscription().transcribe(r)): TranscriptionProvider => ({ name: 'openai', model: 'stt', pricePerMinuteUsd: 1, transcribe });
  const spent = async () => (await spendingSummary(db(), harbor.organizationId)).day.costUsd;
  it('does not run without spending limits, charges by the minute with them, and nothing for a refusal', async () => {
    let called = false;
    const { job } = await submit(recording(10));
    expect(await run(job.id, paid(() => ((called = true), Promise.reject(new Error('must not be called')))))).toBe('failed');
    expect({ called, code: (await get(job.id)).errorCode }).toEqual({ called: false, code: 'spending_limit' });
    await setSpendingLimits(db(), harbor.organizationId, user('admin'), { dailyCostUsd: 1, monthlyCostUsd: 1 });
    expect(await run((await submit(recording(11))).job.id, paid())).toBe('completed');
    const one = await spent();
    expect(one).toBeCloseTo(0.2, 2);
    expect(await run((await submit(recording(12))).job.id, paid(() => Promise.reject(new TranscriptionError('rejected'))))).toBe('failed');
    expect(await spent()).toBe(one);
    expect((await spendingSummary(db(), harbor.organizationId)).held.calls).toBe(0);
  });
});

describe('asynchronous transcript uploads', () => {
  async function upload(rows: number) {
    const content = Array.from({ length: rows }, (_, i) => JSON.stringify({ external_id: `up-${i}`, started_at: '2026-10-01T10:00:00Z', transcript: 'Agent: Hello, how can I help?\nCustomer: My router keeps dropping.' })).join('\n');
    const storagePath = join(dir, `${crypto.randomUUID()}.upload`);
    writeFileSync(storagePath, content);
    return { storagePath, job: (await createIngestionJob(db(), { organizationId: harbor.organizationId, userId: user('analyst'), fileName: 'x.jsonl', byteSize: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'), storagePath, idempotencyKey: null })).job };
  }
  it('report progress and can be cancelled while waiting or running', async () => {
    const waiting = await upload(1);
    expect((await cancelIngestionJob(db(), harbor.organizationId, waiting.job.id)).status).toBe('cancelled');
    expect(existsSync(waiting.storagePath)).toBe(false);
    const { job, storagePath } = await upload(20_000);
    const outcome = runIngestionJob(db(), harbor.organizationId, job.id, DEFAULT_LIMITS, { heartbeatMs: 50 });
    const partial = await waitFor('progress', async () => {
      const j = await getIngestionJob(db(), harbor.organizationId, job.id);
      return j!.processedBytes > 0 && j;
    });
    expect(partial).toMatchObject({ status: 'running' });
    expect(partial.processedBytes).toBeLessThan(partial.byteSize);
    await cancelIngestionJob(db(), harbor.organizationId, job.id);
    expect(await outcome).toBe('cancelled');
    expect(existsSync(storagePath)).toBe(false);
    expect(await db().conversation.count()).toBeLessThan(20_000);
    await expect(cancelIngestionJob(db(), harbor.organizationId, crypto.randomUUID())).rejects.toMatchObject({ code: 'not_found' });
  });
});
