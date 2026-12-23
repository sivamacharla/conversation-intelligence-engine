import { AppError, type IngestionJobDto } from '@cie/contracts';
import type { IngestionLimits } from '@cie/ingestion';
import type { Prisma, PrismaClient } from '@prisma/client';
import { isUniqueViolation } from './client';
import { runIngestionBatch, sanitizeFileName, UploadInterruptedError } from './ingestion-service';
import { ObjectMissingError, StorageIntegrityError, StorageUnavailableError, verify, type ObjectStore } from '@cie/storage';
import { assertOwnUpload, discardUpload, ForeignUploadError, STORAGE_PATIENCE_MS, STORAGE_RETRY_MS, storeFor } from './stored-files';

export const INGESTION_TOPIC = 'ingestion.process';
/** Backpressure: at most this many queued or running jobs per organization. */
export const MAX_PENDING_INGESTION_JOBS = 5;
const MAX_ATTEMPTS = 3;

const toDto = (j: { id: string; status: string; fileName: string | null; byteSize: bigint; sha256: string; batchId: string | null; errorCode: string | null; attempts: number; createdAt: Date; finishedAt: Date | null }): IngestionJobDto => ({
  id: j.id,
  status: j.status as IngestionJobDto['status'],
  fileName: j.fileName,
  byteSize: Number(j.byteSize),
  sha256: j.sha256,
  batchId: j.batchId,
  errorCode: j.errorCode,
  attempts: j.attempts,
  createdAt: j.createdAt.toISOString(),
  finishedAt: j.finishedAt?.toISOString() ?? null,
  processedBytes: j.status === 'completed' ? Number(j.byteSize) : 0,
});

/**
 * Records a stored upload as a queued job and announces it, in one transaction. Refused with 429
 * when the organization already has MAX_PENDING_INGESTION_JOBS queued or running (backpressure;
 * counted under a per-organization lock so concurrent requests cannot exceed it). The same
 * Idempotency-Key returns the existing job.
 */
export async function createIngestionJob(
  prisma: PrismaClient,
  input: { organizationId: string; userId: string; fileName: string | null; byteSize: number; sha256: string; storagePath: string; idempotencyKey: string | null; traceparent?: string | null },
): Promise<{ job: IngestionJobDto; replayed: boolean }> {
  if (input.idempotencyKey) {
    const existing = await prisma.ingestionJob.findUnique({ where: { organizationId_idempotencyKey: { organizationId: input.organizationId, idempotencyKey: input.idempotencyKey } } });
    if (existing) {
      if (existing.sha256 !== input.sha256) throw new AppError('idempotency_key_reused', 'This Idempotency-Key was already used for a different file.', { jobId: existing.id });
      return { job: toDto(existing), replayed: true };
    }
  }
  try {
    const job = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cie:ingestion-jobs:${input.organizationId}`}))`;
      const pending = await tx.ingestionJob.count({ where: { organizationId: input.organizationId, status: { in: ['queued', 'running'] } } });
      if (pending >= MAX_PENDING_INGESTION_JOBS) throw new AppError('rate_limited', `At most ${MAX_PENDING_INGESTION_JOBS} uploads can wait for processing at once. Try again when one finishes.`, { pending });
      const j = await tx.ingestionJob.create({
        data: { organizationId: input.organizationId, userId: input.userId, status: 'queued', fileName: sanitizeFileName(input.fileName), byteSize: BigInt(input.byteSize), sha256: input.sha256, storagePath: input.storagePath, idempotencyKey: input.idempotencyKey },
      });
      await tx.outboxEvent.create({ data: { organizationId: input.organizationId, topic: INGESTION_TOPIC, payload: { jobId: j.id, ...(input.traceparent ? { traceparent: input.traceparent } : {}) } } });
      return j;
    });
    return { job: toDto(job), replayed: false };
  } catch (error) {
    if (isUniqueViolation(error) && input.idempotencyKey) return createIngestionJob(prisma, input);
    throw error;
  }
}

/** Bytes of the file the running batch has read, for a progress bar. The batch key names the job. */
async function withProgress(prisma: PrismaClient, organizationId: string, jobs: IngestionJobDto[]): Promise<IngestionJobDto[]> {
  const running = jobs.filter((j) => j.status === 'running');
  if (!running.length) return jobs;
  const batches = await prisma.ingestionBatch.findMany({ where: { organizationId, idempotencyKey: { in: running.map((j) => `job:${j.id}`) } }, select: { idempotencyKey: true, receivedBytes: true } });
  return jobs.map((j) => ({ ...j, processedBytes: j.status === 'completed' ? j.byteSize : Math.min(j.byteSize, batches.find((b) => b.idempotencyKey === `job:${j.id}`)?.receivedBytes ?? 0) }));
}

export async function getIngestionJob(prisma: PrismaClient, organizationId: string, id: string): Promise<IngestionJobDto | null> {
  const j = await prisma.ingestionJob.findFirst({ where: { id, organizationId } });
  return j ? (await withProgress(prisma, organizationId, [toDto(j)]))[0]! : null;
}

export async function listIngestionJobs(prisma: PrismaClient, organizationId: string): Promise<IngestionJobDto[]> {
  const rows = await prisma.ingestionJob.findMany({ where: { organizationId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20 });
  return withProgress(prisma, organizationId, rows.map(toDto));
}

/** Cancels a waiting job at once, or asks the worker running it to stop at its next heartbeat. */
export async function cancelIngestionJob(prisma: PrismaClient, organizationId: string, id: string, store?: ObjectStore): Promise<IngestionJobDto> {
  const now = new Date();
  const waiting = await prisma.ingestionJob.updateMany({ where: { id, organizationId, status: 'queued' }, data: { status: 'cancelled', cancelRequestedAt: now, finishedAt: now } });
  if (!waiting.count) await prisma.ingestionJob.updateMany({ where: { id, organizationId, status: 'running', cancelRequestedAt: null }, data: { cancelRequestedAt: now } });
  const job = await prisma.ingestionJob.findFirst({ where: { id, organizationId } });
  if (!job) throw new AppError('not_found', 'Job not found.');
  if (job.status === 'completed' || job.status === 'failed') throw new AppError('conflict', `This upload has already ${job.status === 'completed' ? 'finished' : 'failed'}.`);
  if (waiting.count) await discardUpload(store, organizationId, job.storagePath);
  return toDto(job);
}

/**
 * Ingests a stored upload from disk with the normal ingestion service (streaming, bounded memory),
 * using the job id as the batch's idempotency key so a retry after a crash resumes the same batch.
 * The claim is compare-and-set, so a duplicate queue message does nothing. The stored file is
 * removed once the job is finished either way.
 *
 * The attempt number is the claim's fencing token (P409): it only ever goes up, and every later
 * write checks it. A worker that was paused, declared lost and replaced can therefore not reopen or
 * fail the job its successor is working on or has finished, nor delete its file.
 */
export async function runIngestionJob(
  prisma: PrismaClient,
  organizationId: string,
  jobId: string,
  limits: IngestionLimits,
  options: { heartbeatMs?: number; leaseMs?: number; store?: ObjectStore } = {},
): Promise<'completed' | 'failed' | 'cancelled' | 'retry' | 'skipped'> {
  const [job] = await prisma.ingestionJob.updateManyAndReturn({ where: { id: jobId, organizationId, status: 'queued' }, data: { status: 'running', attempts: { increment: 1 } } });
  if (!job) return 'skipped';
  const mine = { id: job.id, status: 'running', attempts: job.attempts };
  /** Ends this claim; false when it is no longer ours. */
  const finish = async (data: Prisma.IngestionJobUncheckedUpdateManyInput) => (await prisma.ingestionJob.updateMany({ where: mine, data: { ...data, finishedAt: new Date() } })).count === 1;
  // A heartbeat keeps updated_at fresh so the reconciler can tell a long upload from a lost worker.
  // The same beat notices a cancellation and stops the reader.
  let cancelled = false;
  let stop: (() => void) | null = null;
  const heartbeat = setInterval(() => {
    prisma.ingestionJob
      .update({ where: mine, data: { status: 'running' }, select: { cancelRequestedAt: true } })
      .then((j) => {
        if (!j.cancelRequestedAt) return;
        cancelled = true;
        stop?.();
      })
      .catch(() => undefined);
  }, Math.min(1_000, options.heartbeatMs ?? 5_000));
  heartbeat.unref();
  try {
    // No uploader left (deleted user) means nobody is accountable for the file: fail closed.
    if (!job.userId) throw new AppError('forbidden', 'The uploader no longer exists.');
    assertOwnUpload(organizationId, job.storagePath);
    const store = storeFor(options.store, job.storagePath);
    // Read once to the end and compared with the checksum of the upload before the first row is stored.
    await verify(store, job.storagePath, job.sha256);
    const source = await store.open(job.storagePath);
    // Errors reach the reader through iteration; without this one before that would end the process.
    source.on('error', () => undefined);
    stop = () => source.destroy(new UploadInterruptedError());
    const result = await runIngestionBatch(prisma, {
      organizationId,
      userId: job.userId,
      fileName: job.fileName,
      source,
      limits,
      idempotencyKey: `job:${job.id}`,
      receivedAt: job.createdAt,
      // Re-checked in every write transaction: an uploader whose access is revoked stops there.
      guard: { userId: job.userId, permission: 'ingestion:create' },
      ...(options.leaseMs ? { leaseMs: options.leaseMs } : {}),
    });
    if (!(await finish({ status: 'completed', batchId: result.batchId, errorCode: null }))) return 'skipped';
    await discardUpload(options.store, organizationId, job.storagePath);
    return 'completed';
  } catch (error) {
    const away = error instanceof StorageUnavailableError;
    const code = error instanceof AppError ? error.code : error instanceof ObjectMissingError ? 'upload_missing' : error instanceof StorageIntegrityError ? 'upload_damaged' : error instanceof ForeignUploadError ? 'upload_foreign' : away ? 'storage_unavailable' : 'internal_error';
    // File problems (bad format, too large) will not improve on retry; infrastructure failures may.
    const permanent = error instanceof ObjectMissingError || error instanceof ForeignUploadError || (error instanceof AppError && ['invalid_file', 'unsupported_media_type', 'payload_too_large', 'idempotency_key_reused', 'forbidden', 'authorization_revoked'].includes(error.code));
    const batch = await prisma.ingestionBatch.findUnique({ where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: `job:${job.id}` } }, select: { id: true } });
    if (cancelled) {
      // Rows committed before the cancellation stay, as with any interrupted upload; the batch says so.
      if (!(await finish({ status: 'cancelled', errorCode: null, batchId: batch?.id ?? null }))) return 'skipped';
      await discardUpload(options.store, organizationId, job.storagePath);
      return 'cancelled';
    }
    // Storage that is away is not the file's fault, so for a while it does not count against it.
    const waitForStorage = away && Date.now() - job.createdAt.getTime() < STORAGE_PATIENCE_MS;
    if (permanent || (job.attempts >= MAX_ATTEMPTS && !waitForStorage)) {
      if (!(await finish({ status: 'failed', errorCode: code, batchId: batch?.id ?? null }))) return 'skipped';
      await discardUpload(options.store, organizationId, job.storagePath);
      return 'failed';
    }
    return prisma.$transaction(async (tx) => {
      const requeued = await tx.ingestionJob.updateMany({ where: mine, data: { status: 'queued', errorCode: code } });
      if (requeued.count !== 1) return 'skipped';
      await tx.outboxEvent.create({ data: { organizationId, topic: INGESTION_TOPIC, payload: { jobId: job.id }, availableAt: new Date(Date.now() + (away ? STORAGE_RETRY_MS : 2_000 * 2 ** job.attempts)) } });
      return 'retry';
    });
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Recovery for the job queue: a running job whose heartbeat stopped (its worker died) is queued
 * again, and a queued job with no pending announcement (a lost queue message) is announced again.
 * Duplicate messages are harmless: the claim is compare-and-set and the batch is idempotent.
 */
export async function reconcileIngestionJobs(prisma: PrismaClient, options: { staleAfterMs: number; store?: ObjectStore }): Promise<{ requeued: number; reannounced: number; exhausted: number }> {
  const cutoff = new Date(Date.now() - options.staleAfterMs);
  let requeued = 0;
  let exhausted = 0;
  // A file that takes its worker down every time never reaches the error handler that counts
  // attempts, so the limit is enforced here too.
  const poison = await prisma.ingestionJob.findMany({ where: { status: 'running', updatedAt: { lt: cutoff }, attempts: { gte: MAX_ATTEMPTS } }, select: { id: true, organizationId: true, storagePath: true }, take: 100 });
  for (const j of poison) {
    const failed = await prisma.ingestionJob.updateMany({ where: { id: j.id, status: 'running', updatedAt: { lt: cutoff } }, data: { status: 'failed', errorCode: 'attempts_exhausted', finishedAt: new Date() } });
    if (failed.count !== 1) continue;
    exhausted++;
    await discardUpload(options.store, j.organizationId, j.storagePath);
  }
  let reannounced = 0;
  const stale = await prisma.ingestionJob.findMany({ where: { status: 'running', updatedAt: { lt: cutoff }, attempts: { lt: MAX_ATTEMPTS } }, select: { id: true, organizationId: true }, take: 100 });
  for (const j of stale) {
    await prisma.$transaction(async (tx) => {
      const moved = await tx.ingestionJob.updateMany({ where: { id: j.id, status: 'running', updatedAt: { lt: cutoff } }, data: { status: 'queued', errorCode: 'worker_lost' } });
      if (moved.count !== 1) return;
      await tx.outboxEvent.create({ data: { organizationId: j.organizationId, topic: INGESTION_TOPIC, payload: { jobId: j.id } } });
      requeued++;
    });
  }
  const orphans = await prisma.$queryRaw<Array<{ id: string; organization_id: string }>>`
    SELECT j.id, j.organization_id FROM ingestion_jobs j
    WHERE j.status = 'queued' AND j.updated_at < ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM outbox_events o WHERE o.topic = ${INGESTION_TOPIC} AND o.published_at IS NULL AND o.payload->>'jobId' = j.id::text)
    LIMIT 100`;
  for (const o of orphans) {
    await prisma.$transaction(async (tx) => {
      const touched = await tx.ingestionJob.updateMany({ where: { id: o.id, status: 'queued', updatedAt: { lt: cutoff } }, data: { status: 'queued' } });
      if (touched.count !== 1) return;
      await tx.outboxEvent.create({ data: { organizationId: o.organization_id, topic: INGESTION_TOPIC, payload: { jobId: o.id } } });
      reannounced++;
    });
  }
  return { requeued, reannounced, exhausted };
}
