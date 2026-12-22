import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError, Uuid } from '@cie/contracts';
import { createIngestionJob, getIngestionJob, MAX_PENDING_INGESTION_JOBS, type PrismaClient } from '@cie/db';
import { ACCEPTED_EXTENSIONS } from '@cie/ingestion';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';
import type { AppConfig } from '../config';
import { traceparentFor } from '../tracing';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/**
 * Asynchronous upload: the file is streamed to disk (constant memory, hashed and size-checked on
 * the way), recorded as a queued job and processed by the worker. The response is 202 with the
 * job; poll GET /v1/ingestion/jobs/:id. Refused with 429 while the organization already has
 * MAX_PENDING_INGESTION_JOBS waiting (backpressure).
 */
export const ingestionJobRoutes: FastifyPluginCallback<{ prisma: PrismaClient; config: AppConfig }> = (app, { prisma, config }, done) => {
  const limits = config.ingest;

  app.post(
    '/v1/ingestion/jobs',
    { preHandler: requirePermission('ingestion:create'), config: { rateLimit: { max: config.rateLimit.uploadsPerMin, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const auth = sessionOf(request);
      const declared = Number(request.headers['content-length']);
      if (Number.isFinite(declared) && declared > limits.maxUploadBytes + MULTIPART_OVERHEAD_BYTES) throw new AppError('payload_too_large', `Uploads are limited to ${limits.maxUploadBytes} bytes.`);
      if (!request.isMultipart()) throw new AppError('unsupported_media_type', 'Send the file as multipart/form-data in a field named "file".');
      const header = request.headers['idempotency-key'];
      if (header !== undefined && (typeof header !== 'string' || !IDEMPOTENCY_KEY.test(header))) throw new AppError('validation_failed', 'Idempotency-Key must be 8-128 characters of letters, digits, ".", "_", ":" or "-".');
      const idempotencyKey = header ?? null;

      // Cheap early refusal so a full queue does not cost a stored file (the transaction re-checks).
      const pending = await prisma.ingestionJob.count({ where: { organizationId: auth.organizationId, status: { in: ['queued', 'running'] } } });
      if (pending >= MAX_PENDING_INGESTION_JOBS && !idempotencyKey) throw new AppError('rate_limited', `At most ${MAX_PENDING_INGESTION_JOBS} uploads can wait for processing at once. Try again when one finishes.`, { pending });

      const part = await request.file();
      if (!part) throw new AppError('invalid_file', 'No file was attached. Use a form field named "file".');
      const reject = (error: AppError): never => {
        part.file.resume();
        throw error;
      };
      if (part.fieldname !== 'file') reject(new AppError('invalid_file', 'Use a form field named "file".'));
      const name = part.filename.toLowerCase();
      if (!ACCEPTED_EXTENSIONS.some((ext) => name.endsWith(ext))) reject(new AppError('unsupported_media_type', `Accepted file types: ${ACCEPTED_EXTENSIONS.join(', ')}.`));

      await mkdir(config.ingestStorageDir, { recursive: true, mode: 0o700 });
      const path = join(config.ingestStorageDir, `${crypto.randomUUID()}.upload`);
      const hash = createHash('sha256');
      let bytes = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > limits.maxUploadBytes) return callback(new AppError('payload_too_large', `The file exceeds the ${limits.maxUploadBytes}-byte limit.`));
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      // A client that disconnects mid-upload may never end the stream: stop on the response closing.
      const abort = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) abort.abort();
      };
      reply.raw.once('close', onClose);
      try {
        await pipeline(part.file, meter, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: abort.signal });
      } catch (error) {
        await rm(path, { force: true });
        part.file.resume();
        if ((error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw new AppError('payload_too_large', `The file exceeds the ${limits.maxUploadBytes}-byte limit.`);
        throw error;
      } finally {
        reply.raw.off('close', onClose);
      }
      if (bytes === 0) {
        await rm(path, { force: true });
        throw new AppError('invalid_file', 'The file is empty.');
      }
      try {
        const { job, replayed } = await createIngestionJob(prisma, {
          organizationId: auth.organizationId,
          userId: auth.userId,
          fileName: part.filename,
          byteSize: bytes,
          sha256: hash.digest('hex'),
          storagePath: path,
          idempotencyKey,
          traceparent: traceparentFor(request),
        });
        if (replayed) await rm(path, { force: true });
        reply.code(replayed ? 200 : 202);
        return { job, replayed };
      } catch (error) {
        await rm(path, { force: true });
        throw error;
      }
    },
  );

  app.get('/v1/ingestion/jobs/:id', { preHandler: requirePermission('ingestion:read') }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const job = Uuid.safeParse(id).success ? await getIngestionJob(prisma, sessionOf(request).organizationId, id) : null;
    if (!job) throw new AppError('not_found', 'Job not found.');
    return job;
  });
  done();
};
