/**
 * Release-hardening cases for the workers, on real PostgreSQL and Redis. P401: deletion during analysis. P407: a crash
 * while deleting stored files. P408: late work must not bring deleted data back. P409: a stale worker must not
 * overwrite a newer one. P410: storage that fails for a while. P413: very long recordings.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockHandlers } from '@cie/agents';
import { createAudioJob, createIngestionJob, deleteConversation, deleteConversations, deleteOrganization, getAudioJob, reconcileAudioJobs, reconcileIngestionJobs, runAudioJob, runIngestionBatch, runIngestionJob, setSpendingLimits, spendingSummary, UploadInterruptedError, WorkerCrash, type PrismaClient, type SeededTenant } from '@cie/db';
import { DEFAULT_LIMITS } from '@cie/ingestion';
import { MockProvider, type GenerateRequest, type LlmProvider } from '@cie/providers';
import { MockTranscription, toneWav, type TranscriptionProvider, type Turn } from '@cie/transcription';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearPrefix, createRun, db, ingestSynthetic, resetData, startTestWorker, testConfig, waitFor, waitForRun, type TestWorker } from './helpers';

let dir: string;
let harbor: SeededTenant;
let org: string;
const workers: TestWorker[] = [];
const user = (role: string) => Object.values(harbor.users).find((u) => u.role === role)!.userId;
const start = async (options: Parameters<typeof startTestWorker>[1] = {}, env: Record<string, string> = {}) => {
  const w = await startTestWorker(testConfig(env), options);
  workers.push(w);
  return w;
};
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cie-release-'));
  harbor = (await resetData()).harborview!;
  org = harbor.organizationId;
});
afterEach(async () => {
  for (const w of workers.splice(0)) {
    await w.stop();
    await clearPrefix(w.config.QUEUE_PREFIX);
  }
  rmSync(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await db().$disconnect();
});

const recording = (seed = 0) => toneWav({ durationMs: 8_000 + seed * 20, tones: [0, 1, 2, 3].map((i) => ({ channel: i % 2, startMs: i * 1_900, endMs: i * 1_900 + 1_500 })) });
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const stored = (content: Buffer | string) => {
  const path = join(dir, `${crypto.randomUUID()}.upload`);
  writeFileSync(path, content);
  return path;
};
async function audioJob(audio = recording()) {
  const storagePath = stored(audio);
  const { job } = await createAudioJob(db(), { organizationId: org, userId: user('analyst'), fileName: 'call.wav', format: 'wav', byteSize: audio.length, sha256: sha(audio), storagePath, metadata: { startedAt: '2026-11-20T10:00:00.000Z' } });
  return { id: job.id, storagePath };
}
const line = (id: string) => JSON.stringify({ external_id: id, started_at: '2026-10-01T10:00:00Z', transcript: `Agent: Hello, how can I help?\nCustomer: My router keeps dropping, reference ${id}.` });
async function textJob(ids: string[]) {
  const content = `${ids.map(line).join('\n')}\n`;
  const storagePath = stored(content);
  const { job } = await createIngestionJob(db(), { organizationId: org, userId: user('analyst'), fileName: 'x.jsonl', byteSize: Buffer.byteLength(content), sha256: sha(content), storagePath, idempotencyKey: null });
  return { id: job.id, storagePath, content };
}
const runAudio = (id: string, provider: TranscriptionProvider = new MockTranscription(), options: Partial<Parameters<typeof runAudioJob>[5]> = {}) => runAudioJob(db(), org, id, 'w', provider, { ingest: DEFAULT_LIMITS, ...options });
const externalIds = async () => (await db().conversation.findMany({ where: { organizationId: org }, select: { externalId: true }, orderBy: { externalId: 'asc' } })).map((c) => c.externalId);
const counting = (turns?: Turn[]): TranscriptionProvider & { calls: number } => ({
  name: 'openai',
  model: 'stt',
  pricePerMinuteUsd: 1,
  calls: 0,
  async transcribe(r) {
    this.calls++;
    const t = await new MockTranscription().transcribe(r);
    return turns ? { ...t, turns } : t;
  },
});

describe('P401 a conversation deleted while it is being analysed', () => {
  it('costs no repeated model calls, and does not fail the run or lose the other results', async () => {
    const { batchId } = await ingestSynthetic(harbor, 12, 4);
    const [victim] = await db().conversation.findMany({ where: { batchId }, orderBy: { startedAt: 'asc' }, take: 1 });
    const total = await db().conversation.count();
    const inner = new MockProvider({ handlers: mockHandlers });
    let extractCalls = 0;
    const provider: LlmProvider = { name: inner.name, model: inner.model, generate: <T>(r: GenerateRequest<T>) => ((extractCalls += r.purpose === 'extraction.extract' ? 1 : 0), inner.generate(r)) };
    let deleted = false;
    const w = await start({
      provider,
      beforeCommit: async (task) => {
        if (task.stage !== 'extract' || deleted) return;
        deleted = true;
        await deleteConversation(db(), org, user('admin'), victim!.id);
      },
    });
    const runId = await createRun(harbor, { scope: { batchId } });
    expect(await waitForRun(runId)).toBe('succeeded');
    expect(w.outcomes).not.toContain('retried');
    expect(extractCalls).toBeLessThan(2 * total);
    expect(await db().extraction.count({ where: { runId } })).toBe(total - 1);
    expect((await db().agentRun.findUniqueOrThrow({ where: { id: runId } })).summary).toMatchObject({ population: total - 1, failed: 0, deleted: 1 });
  });
  it('deleted during topic discovery: the topics keep no reference to it', async () => {
    const { batchId } = await ingestSynthetic(harbor, 12, 5);
    let victim = '';
    await start({
      beforeCommit: async (task) => {
        if (task.stage !== 'discover') return;
        victim = (await db().conversation.findFirstOrThrow({ where: { batchId }, orderBy: { startedAt: 'asc' } })).id;
        await db().$transaction(async (tx) => deleteConversations(tx, org, (await tx.conversation.findMany({ where: { batchId }, take: 6, orderBy: { startedAt: 'asc' } })).map((c) => c.id)));
      },
    });
    const runId = await createRun(harbor, { scope: { batchId } });
    expect(await waitForRun(runId)).toBe('succeeded');
    expect(victim).not.toBe('');
    const alive = new Set((await db().conversation.findMany({ select: { id: true } })).map((c) => c.id));
    const cited = (await db().topic.findMany()).flatMap((t) => t.evidence as Array<{ conversationId: string }>).map((e) => e.conversationId);
    expect(cited.filter((id) => !alive.has(id))).toEqual([]);
  });
});

describe('P407 a process that dies between finishing work and deleting the stored file', () => {
  it('leaves files that the next recovery sweep removes; files in use are never touched', async () => {
    const old = new Date(Date.now() - 3 * 3_600_000);
    const done = await audioJob(recording(1));
    expect(await runAudio(done.id)).toBe('completed');
    writeFileSync(done.storagePath, recording(1)); // completed, but the process died before deleting it
    const finished = await textJob(['a']);
    await db().ingestionJob.update({ where: { id: finished.id }, data: { status: 'failed', finishedAt: new Date() } });
    const waiting = await textJob(['b']);
    const running = await audioJob(recording(2));
    await db().audioJob.update({ where: { id: running.id }, data: { status: 'running', leaseOwner: 'someone', leaseExpiresAt: new Date(Date.now() + 60_000) } });
    const gone = stored('the organization of this file was deleted');
    const foreign = join(dir, 'notes.txt');
    writeFileSync(foreign, 'not an upload');
    for (const f of [done.storagePath, finished.storagePath, waiting.storagePath, running.storagePath, gone, foreign]) utimesSync(f, old, old);
    const uploading = stored('still being uploaded, so no job yet');

    const w = await start({}, { INGEST_STORAGE_DIR: dir, WORKER_ROLES: 'analysis', RELAY_INTERVAL_MS: '60000' });
    await w.reconcileOnce();
    expect([done.storagePath, finished.storagePath, gone].map(existsSync)).toEqual([false, false, false]);
    expect([waiting.storagePath, running.storagePath, foreign, uploading].map(existsSync)).toEqual([true, true, true, true]);
  });
  it('after an organization is deleted, its files go too even if the API died right after the commit', async () => {
    const a = await audioJob(recording(3));
    const { storagePaths } = await deleteOrganization(db(), org, 'harborview');
    expect(storagePaths).toEqual([a.storagePath]);
    utimesSync(a.storagePath, new Date(0), new Date(0));
    await (await start({}, { INGEST_STORAGE_DIR: dir })).reconcileOnce();
    expect(existsSync(a.storagePath)).toBe(false);
  });
});

describe('P408 work that started before a deletion must not bring the data back', () => {
  it('a recording whose worker died after storing the conversation is not transcribed, paid for or stored again', async () => {
    await setSpendingLimits(db(), org, user('admin'), { dailyCostUsd: 10, monthlyCostUsd: 10 });
    const { id, storagePath } = await audioJob();
    const provider = counting();
    await expect(runAudio(id, provider, { onStep: (s) => { if (s === 'ingested') throw new WorkerCrash('killed'); } })).rejects.toBeInstanceOf(WorkerCrash);
    const conversation = await db().conversation.findFirstOrThrow();
    await deleteConversation(db(), org, user('admin'), conversation.id);
    await db().$executeRaw`UPDATE audio_jobs SET lease_expires_at = now() - interval '1 second'`;
    await reconcileAudioJobs(db(), { staleAfterMs: 60_000 });
    const spent = (await spendingSummary(db(), org)).day.costUsd;
    expect(await runAudio(id, provider)).toBe('failed');
    expect(await getAudioJob(db(), org, id)).toMatchObject({ status: 'failed', errorCode: 'conversation_deleted', conversationId: null, fileName: null });
    expect(provider.calls).toBe(1);
    expect((await spendingSummary(db(), org)).day.costUsd).toBe(spent);
    expect(await externalIds()).toEqual([]);
    expect(existsSync(storagePath)).toBe(false);
  });
  it('a recording deleted while its transcript is being stored stays deleted', async () => {
    const { id } = await audioJob();
    const outcome = await runAudio(id, undefined, { onStep: async (s) => { if (s === 'ingested') await deleteConversation(db(), org, user('admin'), (await db().conversation.findFirstOrThrow()).id); } });
    expect(outcome).toBe('failed');
    expect(await getAudioJob(db(), org, id)).toMatchObject({ errorCode: 'conversation_deleted' });
    expect(await externalIds()).toEqual([]);
  });
  it('an upload resumed after a crash leaves out what was deleted in between, and says so', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `up-${String(i).padStart(2, '0')}`);
    const job = await textJob(ids);
    // The first attempt stores 20 rows and dies.
    await runIngestionBatch(db(), {
      organizationId: org, userId: user('analyst'), fileName: 'x.jsonl', limits: DEFAULT_LIMITS, idempotencyKey: `job:${job.id}`, chunkSize: 5,
      source: (async function* () {
        yield Buffer.from(`${ids.slice(0, 20).map(line).join('\n')}\n`);
        await new Promise((r) => setTimeout(r, 200));
        throw new UploadInterruptedError();
      })(),
    }).catch(() => undefined);
    expect((await externalIds()).length).toBeGreaterThanOrEqual(15);
    const victim = await db().conversation.findFirstOrThrow({ where: { externalId: 'up-03' } });
    await deleteConversation(db(), org, user('admin'), victim.id);
    expect(await runIngestionJob(db(), org, job.id, DEFAULT_LIMITS)).toBe('completed');
    expect(await externalIds()).toEqual(ids.filter((i) => i !== 'up-03'));
    expect((await db().ingestionRejection.findMany()).map((r) => [r.code, r.externalId])).toEqual([['conversation_deleted', null]]);
    // The marker belongs to one organization: the same id elsewhere is untouched.
    const cedar = await db().organization.findUniqueOrThrow({ where: { slug: 'cedar-ridge' }, include: { memberships: true } });
    await runIngestionBatch(db(), { organizationId: cedar.id, userId: cedar.memberships[0]!.userId, fileName: 'x.jsonl', limits: DEFAULT_LIMITS, receivedAt: new Date(0), source: (async function* () { yield await Promise.resolve(Buffer.from(`${line('up-03')}\n`)); })() });
    expect(await db().conversation.count({ where: { organizationId: cedar.id, externalId: 'up-03' } })).toBe(1);
    // A new upload is a new decision by a person, so it is allowed.
    const again = await textJob(['up-03']);
    expect(await runIngestionJob(db(), org, again.id, DEFAULT_LIMITS)).toBe('completed');
    expect(await externalIds()).toEqual(ids);
  });
});

describe('P409 a stale upload worker', () => {
  /** A client whose first batch creation waits, then fails, as for a worker that was paused and lost its database. */
  function paused(): { client: PrismaClient; resume: () => void; reached: Promise<void> } {
    let resume = () => {};
    let arrived = () => {};
    const gate = new Promise<void>((r) => (resume = r));
    const reached = new Promise<void>((r) => (arrived = r));
    const client = db().$extends({ query: { ingestionBatch: { async create() { arrived(); await gate; throw new Error('connection lost'); } } } }) as unknown as PrismaClient;
    return { client, resume, reached };
  }
  it('cannot reopen a job that another worker has finished', async () => {
    const job = await textJob(['a', 'b']);
    const { client, resume, reached } = paused();
    const stale = runIngestionJob(client, org, job.id, DEFAULT_LIMITS, { heartbeatMs: 60_000 });
    await reached;
    await db().$executeRaw`UPDATE ingestion_jobs SET updated_at = now() - interval '1 hour'`;
    expect(await reconcileIngestionJobs(db(), { staleAfterMs: 60_000 })).toMatchObject({ requeued: 1 });
    expect(await runIngestionJob(db(), org, job.id, DEFAULT_LIMITS)).toBe('completed');
    const messages = await db().outboxEvent.count();
    resume();
    expect(await stale).toBe('skipped');
    expect(await db().ingestionJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: 'completed', errorCode: null });
    expect(await db().outboxEvent.count()).toBe(messages);
  });
  it('cannot fail a job, or delete its file, while another worker is on it', async () => {
    const job = await textJob(['a']);
    const { client, resume, reached } = paused();
    await db().ingestionJob.update({ where: { id: job.id }, data: { attempts: 2 } });
    const stale = runIngestionJob(client, org, job.id, DEFAULT_LIMITS, { heartbeatMs: 60_000 });
    await reached;
    await db().ingestionJob.update({ where: { id: job.id }, data: { attempts: 4 } }); // the next claim
    resume();
    expect(await stale).toBe('skipped');
    expect(await db().ingestionJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: 'running' });
    expect(existsSync(job.storagePath)).toBe(true);
  });
  it('a file that cannot be deleted does not turn a finished upload into a failed one', async () => {
    const job = await textJob(['a']);
    const client = db().$extends({
      query: {
        ingestionJob: {
          async updateMany({ args, query }) {
            const r = await query(args);
            if ((args.data as { status?: string }).status === 'completed') {
              rmSync(job.storagePath);
              mkdirSync(job.storagePath); // rm() refuses folders, as Windows refuses files that are open
            }
            return r;
          },
        },
      },
    }) as unknown as PrismaClient;
    expect(await runIngestionJob(client, org, job.id, DEFAULT_LIMITS)).toBe('completed');
    expect(await db().ingestionJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: 'completed', errorCode: null });
  });
});

describe('P410 storage that is unreachable for a while', () => {
  it('a job is retried and finishes when the storage is back; the file is not given up', async () => {
    const audio = await audioJob();
    const text = await textJob(['a']);
    const away = `${dir}-away`;
    renameSync(dir, away);
    try {
      expect(await runAudio(audio.id)).toBe('retry');
      expect(await runIngestionJob(db(), org, text.id, DEFAULT_LIMITS)).toBe('retry');
      expect(await getAudioJob(db(), org, audio.id)).toMatchObject({ status: 'queued', errorCode: 'storage_unavailable' });
    } finally {
      renameSync(away, dir);
    }
    expect(await runAudio(audio.id)).toBe('completed');
    expect(await runIngestionJob(db(), org, text.id, DEFAULT_LIMITS)).toBe('completed');
    expect(await db().conversation.count()).toBe(2);
  });
  it('a file that is really gone still fails at once', async () => {
    const audio = await audioJob();
    rmSync(audio.storagePath);
    expect(await runAudio(audio.id)).toBe('failed');
    expect(await getAudioJob(db(), org, audio.id)).toMatchObject({ errorCode: 'upload_missing' });
  });
});

describe('P413 a very long recording', () => {
  it('6,000 turns are stored with their times, confidence and overlaps, and transcribed once', async () => {
    await setSpendingLimits(db(), org, user('admin'), { dailyCostUsd: 10, monthlyCostUsd: 10 });
    const turns: Turn[] = Array.from({ length: 6_000 }, (_, i) => ({ speaker: i % 2 ? 'Customer' : 'Agent', startMs: i, endMs: i + (i % 3 ? 1 : 2), text: `Turn ${i}.`, confidence: (i % 100) / 100, overlaps: i % 3 === 0 }));
    const provider = counting(turns);
    const { id } = await audioJob();
    const started = Date.now();
    expect([await runAudio(id, provider), (await getAudioJob(db(), org, id))!.errorCode]).toEqual(['completed', null]);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(provider.calls).toBe(1);
    const segments = await db().transcriptSegment.findMany({ orderBy: { segmentIndex: 'asc' } });
    expect(segments).toHaveLength(6_000);
    expect(segments.filter((s) => s.overlaps)).toHaveLength(2_000);
    for (const i of [0, 1, 2_999, 5_999]) expect(segments[i]).toMatchObject({ startMs: i, overlaps: i % 3 === 0 });
    expect(segments[5_999]!.confidence).toBeCloseTo(0.99);
  });
  it('the worker notices when its lease is gone and does not finish someone else\'s job', async () => {
    const { id } = await audioJob();
    const outcome = await runAudio(id, undefined, { onStep: async (s) => { if (s === 'transcribed') await db().$executeRaw`UPDATE audio_jobs SET lease_owner = 'another', lease_expires_at = now() + interval '1 minute'`; } });
    expect(outcome).toBe('skipped');
    expect(await waitFor('row', () => db().audioJob.findUniqueOrThrow({ where: { id } }))).toMatchObject({ status: 'running', leaseOwner: 'another' });
  });
});
