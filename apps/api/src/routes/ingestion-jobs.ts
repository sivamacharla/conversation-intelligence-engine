import { AppError, AudioMetadata, Uuid } from '@cie/contracts';
import { cancelAudioJob, cancelIngestionJob, createAudioJob, createIngestionJob, getAudioJob, getIngestionJob, listAudioJobs, listIngestionJobs, MAX_PENDING_AUDIO_JOBS, MAX_PENDING_INGESTION_JOBS, type PrismaClient } from '@cie/db';
import { ACCEPTED_EXTENSIONS } from '@cie/ingestion';
import type { ObjectStore } from '@cie/storage';
import { AUDIO_EXTENSIONS, AudioError, sniffFormat } from '@cie/transcription';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';
import type { AppConfig } from '../config';
import { storeUpload } from '../store-upload';
import { traceparentFor } from '../tracing';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Uploads processed by the workers: transcript files and recordings. The file is stored, a job is
 * queued and the answer is 202 with the job, which can be followed and cancelled. A full queue
 * answers 429 (backpressure), checked again under a lock when the job is created.
 */
export const ingestionJobRoutes: FastifyPluginCallback<{ prisma: PrismaClient; config: AppConfig; store: ObjectStore }> = (app, { prisma, config, store }, done) => {
  const create = requirePermission('ingestion:create');
  const read = requirePermission('ingestion:read');
  const upload = { rateLimit: { max: config.rateLimit.uploadsPerMin, timeWindow: '1 minute' } };
  const idOf = (params: unknown) => {
    const { id } = z.object({ id: z.string() }).parse(params);
    if (!Uuid.safeParse(id).success) throw new AppError('not_found', 'Job not found.');
    return id;
  };
  const found = <T>(job: T | null): T => {
    if (!job) throw new AppError('not_found', 'Job not found.');
    return job;
  };
  /** Keeps a stored file only if a new job owns it. */
  const queued = async <T extends object>(key: string, make: () => Promise<{ job: T; existing: boolean }>): Promise<{ job: T; existing: boolean }> => {
    try {
      const result = await make();
      if (result.existing) await store.delete(key).catch(() => undefined);
      return result;
    } catch (error) {
      await store.delete(key).catch(() => undefined);
      throw error;
    }
  };

  app.post('/v1/ingestion/jobs', { preHandler: create, config: upload }, async (request, reply) => {
    const s = sessionOf(request);
    const header = request.headers['idempotency-key'];
    if (header !== undefined && (typeof header !== 'string' || !IDEMPOTENCY_KEY.test(header))) throw new AppError('validation_failed', 'Idempotency-Key must be 8-128 characters of letters, digits, ".", "_", ":" or "-".');
    const idempotencyKey = header ?? null;
    // Cheap early refusal so a full queue does not cost a stored file.
    const pending = await prisma.ingestionJob.count({ where: { organizationId: s.organizationId, status: { in: ['queued', 'running'] } } });
    if (pending >= MAX_PENDING_INGESTION_JOBS && !idempotencyKey) throw new AppError('rate_limited', `At most ${MAX_PENDING_INGESTION_JOBS} uploads can wait for processing at once. Try again when one finishes.`, { pending });
    const file = await storeUpload(request, reply, store, s.organizationId, { maxBytes: config.ingest.maxUploadBytes, extensions: ACCEPTED_EXTENSIONS });
    const { job, existing } = await queued(file.key, async () => {
      const r = await createIngestionJob(prisma, { organizationId: s.organizationId, userId: s.userId, fileName: file.fileName, byteSize: file.bytes, sha256: file.sha256, storagePath: file.key, idempotencyKey, traceparent: traceparentFor(request) });
      return { job: r.job, existing: r.replayed };
    });
    return reply.code(existing ? 200 : 202).send({ job, replayed: existing });
  });
  app.get('/v1/ingestion/jobs', { preHandler: read }, async (request) => ({ items: await listIngestionJobs(prisma, sessionOf(request).organizationId) }));
  app.get('/v1/ingestion/jobs/:id', { preHandler: read }, async (request) => found(await getIngestionJob(prisma, sessionOf(request).organizationId, idOf(request.params))));
  app.post('/v1/ingestion/jobs/:id/cancel', { preHandler: create }, (request) => cancelIngestionJob(prisma, sessionOf(request).organizationId, idOf(request.params), store));

  // --- recordings -----------------------------------------------------------------------------
  app.post('/v1/audio/jobs', { preHandler: create, config: upload }, async (request, reply) => {
    const s = sessionOf(request);
    const pending = await prisma.audioJob.count({ where: { organizationId: s.organizationId, status: { in: ['queued', 'running'] } } });
    if (pending >= MAX_PENDING_AUDIO_JOBS) throw new AppError('rate_limited', `At most ${MAX_PENDING_AUDIO_JOBS} recordings can wait for transcription at once. Try again when one finishes.`, { pending });
    const file = await storeUpload(request, reply, store, s.organizationId, { maxBytes: config.audioMaxBytes, extensions: Object.keys(AUDIO_EXTENSIONS) });
    const { job, existing } = await queued(file.key, async () => {
      // Decided by content. The worker inspects the whole file before anything is transcribed.
      const format = sniffFormat(file.head);
      const extension = Object.keys(AUDIO_EXTENSIONS).find((e) => file.fileName.toLowerCase().endsWith(e))!;
      const problem = !format ? new AudioError('unsupported_format') : AUDIO_EXTENSIONS[extension] !== format ? new AudioError('extension_mismatch') : null;
      if (!format || problem) throw new AppError('unsupported_media_type', problem!.message, { reason: problem!.code });
      const metadata = AudioMetadata.parse(file.fields);
      const r = await createAudioJob(prisma, { organizationId: s.organizationId, userId: s.userId, fileName: file.fileName, format, byteSize: file.bytes, sha256: file.sha256, storagePath: file.key, metadata, traceparent: traceparentFor(request) });
      return { job: r.job, existing: r.duplicate };
    });
    return reply.code(existing ? 200 : 202).send({ job, duplicate: existing });
  });
  app.get('/v1/audio/jobs', { preHandler: read }, async (request) => ({ items: await listAudioJobs(prisma, sessionOf(request).organizationId), maxBytes: config.audioMaxBytes, extensions: Object.keys(AUDIO_EXTENSIONS) }));
  app.get('/v1/audio/jobs/:id', { preHandler: read }, async (request) => found(await getAudioJob(prisma, sessionOf(request).organizationId, idOf(request.params))));
  app.post('/v1/audio/jobs/:id/cancel', { preHandler: create }, (request) => cancelAudioJob(prisma, sessionOf(request).organizationId, idOf(request.params), store));
  done();
};
