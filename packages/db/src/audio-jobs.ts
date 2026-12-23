import { Readable } from 'node:stream';
import { AppError, type AudioJobDto, type AudioMetadata } from '@cie/contracts';
import type { IngestionLimits } from '@cie/ingestion';
import { ProviderError } from '@cie/providers';
import { AudioError, DEFAULT_AUDIO_LIMITS, inspectAudio, MAX_TURNS, TranscriptionError, type AudioLimits, type TranscriptionProvider, type Turn } from '@cie/transcription';
import type { Prisma, PrismaClient } from '@prisma/client';
import { isUniqueViolation } from './client';
import { deletedSince, lockConversations } from './deletion';
import { runIngestionBatch, sanitizeFileName } from './ingestion-service';
import { WorkerCrash } from './intelligence/actions';
import { reserveSpending, type SpendingHold } from './spending';
import { ObjectMissingError, readVerified, StorageIntegrityError, StorageUnavailableError, type ObjectStore } from '@cie/storage';
import { assertOwnUpload, discardUpload, ForeignUploadError, STORAGE_PATIENCE_MS, STORAGE_RETRY_MS, storeFor } from './stored-files';

export const AUDIO_TOPIC = 'audio.transcribe';
export const MAX_PENDING_AUDIO_JOBS = 5;
export const MAX_AUDIO_ATTEMPTS = 3;

type Row = Prisma.AudioJobGetPayload<object>;
const toDto = (j: Row): AudioJobDto => ({
  id: j.id,
  status: j.status as AudioJobDto['status'],
  fileName: j.fileName,
  format: j.format as AudioJobDto['format'],
  byteSize: Number(j.byteSize),
  durationMs: j.durationMs,
  provider: j.provider,
  model: j.model,
  conversationId: j.conversationId,
  attempts: j.attempts,
  cancelRequested: j.cancelRequestedAt !== null,
  errorCode: j.errorCode,
  createdAt: j.createdAt.toISOString(),
  finishedAt: j.finishedAt?.toISOString() ?? null,
});

/**
 * Queues a stored recording. The same recording (by content) that is waiting, running or done is
 * returned instead of being transcribed, and paid for, again; one that failed or was cancelled can be
 * submitted again. At most MAX_PENDING_AUDIO_JOBS wait per organization, counted under a lock.
 */
export async function createAudioJob(
  prisma: PrismaClient,
  input: { organizationId: string; userId: string; fileName: string | null; format: 'wav' | 'mp3'; byteSize: number; sha256: string; storagePath: string; metadata: AudioMetadata; traceparent?: string | null },
): Promise<{ job: AudioJobDto; duplicate: boolean }> {
  const { organizationId, sha256 } = input;
  const live = () => prisma.audioJob.findFirst({ where: { organizationId, sha256, status: { in: ['queued', 'running', 'completed'] } } });
  const existing = await live();
  if (existing) return { job: toDto(existing), duplicate: true };
  try {
    const job = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cie:audio-jobs:${organizationId}`}))`;
      const pending = await tx.audioJob.count({ where: { organizationId, status: { in: ['queued', 'running'] } } });
      if (pending >= MAX_PENDING_AUDIO_JOBS) throw new AppError('rate_limited', `At most ${MAX_PENDING_AUDIO_JOBS} recordings can wait for transcription at once. Try again when one finishes.`, { pending });
      const j = await tx.audioJob.create({ data: { organizationId, userId: input.userId, status: 'queued', fileName: sanitizeFileName(input.fileName), format: input.format, byteSize: BigInt(input.byteSize), sha256, storagePath: input.storagePath, metadata: input.metadata } });
      await tx.outboxEvent.create({ data: { organizationId, topic: AUDIO_TOPIC, payload: { audioJobId: j.id, ...(input.traceparent ? { traceparent: input.traceparent } : {}) } } });
      return j;
    });
    return { job: toDto(job), duplicate: false };
  } catch (error) {
    const winner = isUniqueViolation(error) ? await live() : null;
    if (winner) return { job: toDto(winner), duplicate: true };
    throw error;
  }
}

export async function getAudioJob(prisma: PrismaClient, organizationId: string, id: string): Promise<AudioJobDto | null> {
  const j = await prisma.audioJob.findFirst({ where: { id, organizationId } });
  return j ? toDto(j) : null;
}
export async function listAudioJobs(prisma: PrismaClient, organizationId: string): Promise<AudioJobDto[]> {
  return (await prisma.audioJob.findMany({ where: { organizationId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20 })).map(toDto);
}

/** Cancels a waiting job at once, or asks the worker running it to stop at its next heartbeat. */
export async function cancelAudioJob(prisma: PrismaClient, organizationId: string, id: string, store?: ObjectStore): Promise<AudioJobDto> {
  const now = new Date();
  const waiting = await prisma.audioJob.updateMany({ where: { id, organizationId, status: 'queued' }, data: { status: 'cancelled', cancelRequestedAt: now, finishedAt: now } });
  if (!waiting.count) await prisma.audioJob.updateMany({ where: { id, organizationId, status: 'running', cancelRequestedAt: null }, data: { cancelRequestedAt: now } });
  const job = await prisma.audioJob.findFirst({ where: { id, organizationId } });
  if (!job) throw new AppError('not_found', 'Recording not found.');
  if (job.status === 'completed' || job.status === 'failed') throw new AppError('conflict', `This recording has already ${job.status === 'completed' ? 'been transcribed' : 'failed'}.`);
  if (waiting.count) await discardUpload(store, organizationId, job.storagePath);
  return toDto(job);
}

export interface AudioJobOptions {
  /** Where the recordings are. */
  store?: ObjectStore;
  ingest: IngestionLimits;
  audio?: AudioLimits;
  leaseMs?: number;
  heartbeatMs?: number;
  timeoutMs?: number;
  shutdown?: AbortSignal;
  /** Test hook, as in executeAction. */
  onStep?: (step: 'claimed' | 'transcribed' | 'ingested') => void | Promise<void>;
}

/**
 * Limits for the transcript itself. It was made here from a recording of limited length, and it is
 * paid for, so it is not refused for having more turns than an uploaded file may have (P413).
 */
const transcriptLimits = (limits: IngestionLimits): IngestionLimits => {
  const atLeast = 16 * 1024 * 1024;
  return { ...limits, maxSegments: MAX_TURNS, maxTranscriptChars: Math.max(limits.maxTranscriptChars, 1_000_000), maxLineBytes: Math.max(limits.maxLineBytes, atLeast), maxUploadBytes: Math.max(limits.maxUploadBytes, atLeast) };
};

const externalIdOf = (job: Row) => (job.metadata as AudioMetadata).externalId ?? `audio-${job.id}`;

/**
 * Transcribes one recording and stores it as a conversation.
 *
 * The transcript exists only in memory until the normal ingestion pipeline has redacted it; it is
 * never logged, stored raw or sent anywhere else. The claim takes a lease with a fencing token;
 * every later write checks it. If a worker dies after the conversation was stored, the retry finds
 * the conversation instead of transcribing (and paying) again. If it was deleted in the meantime, the
 * retry stops: work from before a deletion must not undo it (P408).
 */
export async function runAudioJob(prisma: PrismaClient, organizationId: string, jobId: string, workerId: string, provider: TranscriptionProvider, options: AudioJobOptions): Promise<'completed' | 'failed' | 'cancelled' | 'retry' | 'skipped'> {
  const leaseMs = options.leaseMs ?? 60_000;
  const owner = `${workerId.slice(0, 90)}#${crypto.randomUUID()}`;
  const lease = () => new Date(Date.now() + leaseMs);
  const claimed = await prisma.audioJob.updateMany({ where: { id: jobId, organizationId, status: 'queued', attempts: { lt: MAX_AUDIO_ATTEMPTS } }, data: { status: 'running', attempts: { increment: 1 }, leaseOwner: owner, leaseExpiresAt: lease() } });
  if (claimed.count !== 1) return 'skipped';
  const job = await prisma.audioJob.findFirstOrThrow({ where: { id: jobId, organizationId } });
  const mine = { id: jobId, status: 'running', leaseOwner: owner, leaseExpiresAt: { gt: new Date() } };
  const stop = new AbortController();
  let cancelled = false;
  const heartbeat = setInterval(() => {
    prisma.audioJob
      .updateManyAndReturn({ where: { ...mine, leaseExpiresAt: { gt: new Date() } }, data: { leaseExpiresAt: lease() }, select: { cancelRequestedAt: true } })
      .then(([row]) => {
        if (row && !row.cancelRequestedAt) return;
        cancelled = Boolean(row?.cancelRequestedAt);
        stop.abort();
      })
      .catch(() => undefined);
  }, options.heartbeatMs ?? Math.max(250, Math.floor(leaseMs / 4)));
  heartbeat.unref();
  const signal = options.shutdown ? AbortSignal.any([stop.signal, options.shutdown]) : stop.signal;
  /** Ends the claim. Nothing happens if the lease was lost in the meantime. */
  const finish = async (data: Prisma.AudioJobUncheckedUpdateManyInput, then?: (tx: Prisma.TransactionClient) => Promise<unknown>, first?: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    prisma.$transaction(async (tx) => {
      await first?.(tx);
      const done = await tx.audioJob.updateMany({ where: { ...mine, leaseExpiresAt: { gt: new Date() } }, data: { ...data, leaseOwner: null, leaseExpiresAt: null } });
      if (done.count === 1) await then?.(tx);
      return done.count === 1;
    }, { timeout: 30_000 });
  let hold: SpendingHold | null = null;
  try {
    await options.onStep?.('claimed');
    const find = () => prisma.conversation.findUnique({ where: { organizationId_externalId: { organizationId, externalId: externalIdOf(job) } }, select: { id: true } });
    let stored = await find();
    let turns: Turn[] = [];
    let used: { provider: string; model: string; durationMs: number } | null = null;
    if (!stored) {
      // No uploader left means nobody is accountable for the recording: fail closed.
      if (!job.userId) throw new AppError('authorization_revoked', 'The uploader no longer exists.');
      // Asked before anything is paid for; the ingestion below asks again in its own transaction.
      if ((await deletedSince(prisma, organizationId, [externalIdOf(job)], job.createdAt)).size) throw new RejectedTranscript('conversation_deleted');
      assertOwnUpload(organizationId, job.storagePath);
      const audio = await readVerified(storeFor(options.store, job.storagePath), job.storagePath, job.sha256);
      const info = inspectAudio(audio, job.fileName, options.audio ?? DEFAULT_AUDIO_LIMITS);
      if (provider.pricePerMinuteUsd !== null) hold = await reserveSpending(prisma, { organizationId, provider: provider.name, model: provider.model, tokens: 0, costUsd: (info.durationMs / 60_000) * provider.pricePerMinuteUsd });
      signal.throwIfAborted();
      const costUsd = (info.durationMs / 60_000) * (provider.pricePerMinuteUsd ?? 0);
      let result;
      try {
        result = await provider.transcribe({ audio, info, signal, timeoutMs: options.timeoutMs ?? 300_000 });
      } catch (error) {
        // Refused before processing costs nothing; anything else may have been billed.
        const refused = error instanceof TranscriptionError && ['auth', 'rate_limited', 'rejected'].includes(error.kind);
        await hold?.settle({ tokens: 0, costUsd: refused ? 0 : costUsd });
        hold = null;
        throw error;
      }
      await hold?.settle({ tokens: 0, costUsd });
      hold = null;
      signal.throwIfAborted();
      await options.onStep?.('transcribed');
      turns = result.turns;
      used = { provider: result.provider, model: result.model, durationMs: result.durationMs };
      const { startedAt, product, region, team } = job.metadata as AudioMetadata;
      const row = { external_id: externalIdOf(job), started_at: startedAt, channel: 'voice', product, region, team, segments: turns.map((t) => ({ speaker: t.speaker, text: t.text, start_ms: t.startMs, end_ms: t.endMs })) };
      const batch = await runIngestionBatch(prisma, {
        organizationId,
        userId: job.userId,
        fileName: `audio-${job.id}.jsonl`,
        source: Readable.from([Buffer.from(`${JSON.stringify(row)}\n`)]),
        limits: transcriptLimits(options.ingest),
        receivedAt: job.createdAt,
        // One key per attempt: a second transcription of the same audio can differ by a word.
        idempotencyKey: `audio:${job.id}:${job.attempts}`,
        guard: { userId: job.userId, permission: 'ingestion:create' },
      });
      stored = await find();
      if (!stored) {
        const [rejection] = await prisma.ingestionRejection.findMany({ where: { organizationId, batchId: batch.batchId }, take: 1, select: { code: true } });
        throw new RejectedTranscript(rejection?.code ?? 'rejected');
      }
      await options.onStep?.('ingested');
    }
    const conversationId = stored.id;
    const done = await finish(
      { status: 'completed', conversationId, errorCode: null, finishedAt: new Date(), ...(used ?? {}) },
      async (tx) => {
        if (!turns.length) return;
        // Timing details the text pipeline does not carry. They hold no words. One statement for all of
        // them, joined by hash: a statement per turn ran into the transaction's time limit on a long call.
        const details = JSON.stringify(turns.map((t) => ({ s: t.startMs, e: t.endMs, c: t.confidence, o: t.overlaps })));
        await tx.$executeRaw`SET LOCAL enable_nestloop = off`;
        await tx.$executeRaw`
          UPDATE transcript_segments SET confidence = d.c, "overlaps" = d.o FROM jsonb_to_recordset(${details}::jsonb) AS d(s int, e int, c real, o boolean)
          WHERE organization_id = ${organizationId}::uuid AND conversation_id = ${conversationId}::uuid AND start_ms = d.s AND end_ms = d.e`;
      },
      async (tx) => {
        if (!(await lockConversations(tx, organizationId, [conversationId])).size) throw new RejectedTranscript('conversation_deleted');
      },
    );
    if (!done) return 'skipped';
    await discardUpload(options.store, organizationId, job.storagePath);
    return 'completed';
  } catch (error) {
    if (error instanceof WorkerCrash) throw error;
    await hold?.release();
    if (cancelled) {
      if (!(await finish({ status: 'cancelled', finishedAt: new Date(), errorCode: null }))) return 'skipped';
      await discardUpload(options.store, organizationId, job.storagePath);
      return 'cancelled';
    }
    const { code, retryable } = failureOf(error);
    // A shutdown is not the recording's fault: give the attempt back and let another worker take it.
    if (options.shutdown?.aborted) return (await finish({ status: 'queued', attempts: { decrement: 1 } }, (tx) => announce(tx, organizationId, jobId, 0))) ? 'retry' : 'skipped';
    // Nor is storage that is away, for a while.
    if (error instanceof StorageUnavailableError && Date.now() - job.createdAt.getTime() < STORAGE_PATIENCE_MS) return (await finish({ status: 'queued', attempts: { decrement: 1 }, errorCode: code }, (tx) => announce(tx, organizationId, jobId, STORAGE_RETRY_MS))) ? 'retry' : 'skipped';
    if (retryable && job.attempts < MAX_AUDIO_ATTEMPTS) return (await finish({ status: 'queued', errorCode: code }, (tx) => announce(tx, organizationId, jobId, 2_000 * 2 ** job.attempts))) ? 'retry' : 'skipped';
    // What was deleted is not named either.
    const unnamed = code === 'conversation_deleted' ? { fileName: null, metadata: { startedAt: (job.metadata as AudioMetadata).startedAt } } : {};
    if (!(await finish({ status: 'failed', errorCode: code, finishedAt: new Date(), ...unnamed }))) return 'skipped';
    await discardUpload(options.store, organizationId, job.storagePath);
    return 'failed';
  } finally {
    clearInterval(heartbeat);
  }
}

class RejectedTranscript extends Error {
  constructor(readonly code: string) {
    super('The transcript was rejected by ingestion.');
  }
}

/** A fixed code for the user; provider and database messages are never copied. */
function failureOf(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof AudioError) return { code: error.code, retryable: false };
  if (error instanceof TranscriptionError) return { code: `transcription_${error.kind}`, retryable: error.retryable };
  if (error instanceof ObjectMissingError) return { code: 'upload_missing', retryable: false };
  if (error instanceof ForeignUploadError) return { code: 'upload_foreign', retryable: false };
  if (error instanceof StorageIntegrityError) return { code: 'upload_damaged', retryable: true };
  if (error instanceof StorageUnavailableError) return { code: 'storage_unavailable', retryable: true };
  if (error instanceof RejectedTranscript) return { code: error.code, retryable: false };
  if (error instanceof ProviderError) return { code: 'spending_limit', retryable: false };
  if (error instanceof AppError) return { code: error.code, retryable: !['authorization_revoked', 'forbidden', 'invalid_file'].includes(error.code) };
  return { code: 'internal_error', retryable: true };
}

const announce = (tx: Prisma.TransactionClient, organizationId: string, audioJobId: string, delayMs: number) => tx.outboxEvent.create({ data: { organizationId, topic: AUDIO_TOPIC, payload: { audioJobId }, availableAt: new Date(Date.now() + delayMs) } });

/** Recovery, as for actions: expired leases are retried within the attempt limit, lost messages are announced again. */
export async function reconcileAudioJobs(prisma: PrismaClient, options: { staleAfterMs: number; store?: ObjectStore }): Promise<{ requeued: number; reannounced: number; exhausted: number }> {
  const out = { requeued: 0, reannounced: 0, exhausted: 0 };
  const lost = await prisma.audioJob.findMany({ where: { status: 'running', leaseExpiresAt: { lt: new Date() } }, take: 100 });
  for (const j of lost) {
    const where = { id: j.id, status: 'running', leaseOwner: j.leaseOwner, leaseExpiresAt: { lt: new Date() } };
    const free = { leaseOwner: null, leaseExpiresAt: null };
    if (j.cancelRequestedAt || j.attempts >= MAX_AUDIO_ATTEMPTS) {
      const r = await prisma.audioJob.updateMany({ where, data: { ...free, status: j.cancelRequestedAt ? 'cancelled' : 'failed', errorCode: j.cancelRequestedAt ? null : 'attempts_exhausted', finishedAt: new Date() } });
      if (r.count !== 1) continue;
      if (!j.cancelRequestedAt) out.exhausted++;
      await discardUpload(options.store, j.organizationId, j.storagePath);
      continue;
    }
    await prisma.$transaction(async (tx) => {
      const r = await tx.audioJob.updateMany({ where, data: { ...free, status: 'queued', errorCode: 'worker_lost' } });
      if (r.count !== 1) return;
      await announce(tx, j.organizationId, j.id, 0);
      out.requeued++;
    });
  }
  const cutoff = new Date(Date.now() - options.staleAfterMs);
  const silent = await prisma.$queryRaw<Array<{ id: string; organization_id: string }>>`
    SELECT j.id, j.organization_id FROM audio_jobs j WHERE j.status = 'queued' AND j.updated_at < ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM outbox_events o WHERE o.topic = ${AUDIO_TOPIC} AND o.published_at IS NULL AND o.dead_lettered_at IS NULL AND o.payload->>'audioJobId' = j.id::text) LIMIT 100`;
  for (const s of silent) {
    await prisma.$transaction(async (tx) => {
      if ((await tx.$executeRaw`UPDATE audio_jobs SET updated_at = now() WHERE id = ${s.id}::uuid AND status = 'queued' AND updated_at < ${cutoff}`) !== 1) return;
      await announce(tx, s.organization_id, s.id, 0);
      out.reannounced++;
    });
  }
  return out;
}
