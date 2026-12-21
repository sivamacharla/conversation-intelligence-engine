import { PassThrough } from 'node:stream';
import { AppError, PageQuery, Uuid, type IngestionLimitsDto, type UploadResultDto } from '@cie/contracts';
import { getBatch, listBatches, listRejections, runIngestionBatch, type PrismaClient } from '@cie/db';
import { ACCEPTED_EXTENSIONS, IngestionFileError } from '@cie/ingestion';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';
import type { AppConfig } from '../config';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
/** Headroom for multipart boundaries and part headers when pre-checking Content-Length. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const PREVIEW_REJECTIONS = 20;
const IdParams = z.object({ id: z.string() });

function idempotencyKeyOf(header: string | string[] | undefined): string | null {
  if (header === undefined) return null;
  if (typeof header !== 'string' || !IDEMPOTENCY_KEY.test(header)) {
    throw new AppError('validation_failed', 'Idempotency-Key must be 8-128 characters of letters, digits, ".", "_", ":" or "-".');
  }
  return header;
}

export const ingestionRoutes: FastifyPluginCallback<{ prisma: PrismaClient; config: AppConfig }> = (app, { prisma, config }, done) => {
  const limits = config.ingest;
  const read = requirePermission('ingestion:read');

  app.get('/v1/ingestion/limits', { preHandler: read }, (): IngestionLimitsDto => ({
    maxUploadBytes: limits.maxUploadBytes,
    maxRows: limits.maxRows,
    maxLineBytes: limits.maxLineBytes,
    maxTranscriptChars: limits.maxTranscriptChars,
    maxSegments: limits.maxSegments,
    maxSegmentChars: limits.maxSegmentChars,
    acceptedExtensions: [...ACCEPTED_EXTENSIONS],
  }));

  app.post(
    '/v1/ingestion/batches',
    { preHandler: requirePermission('ingestion:create'), config: { rateLimit: { max: config.rateLimit.uploadsPerMin, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const auth = sessionOf(request);
      const declared = Number(request.headers['content-length']);
      if (Number.isFinite(declared) && declared > limits.maxUploadBytes + MULTIPART_OVERHEAD_BYTES) {
        throw new AppError('payload_too_large', `Uploads are limited to ${limits.maxUploadBytes} bytes.`);
      }
      if (!request.isMultipart()) {
        throw new AppError('unsupported_media_type', 'Send the file as multipart/form-data in a field named "file".');
      }
      const idempotencyKey = idempotencyKeyOf(request.headers['idempotency-key']);
      const part = await request.file();
      if (!part) throw new AppError('invalid_file', 'No file was attached. Use a form field named "file".');

      // The pipeline reads from a PassThrough so that stopping early never destroys the multipart
      // stream; the rest of the request is drained in `finally` so the connection can finish cleanly.
      const source = new PassThrough();
      part.file.on('error', (error: Error & { code?: string }) => {
        // A multipart size-limit error is the same whole-file problem the pipeline reports itself.
        source.destroy(
          error.code === 'FST_REQ_FILE_TOO_LARGE'
            ? new IngestionFileError('payload_too_large', `The file exceeds the ${limits.maxUploadBytes}-byte limit.`)
            : error,
        );
      });
      part.file.pipe(source);
      let result;
      try {
        if (part.fieldname !== 'file') throw new AppError('invalid_file', 'Use a form field named "file".');
        result = await runIngestionBatch(prisma, {
          organizationId: auth.organizationId,
          userId: auth.userId,
          fileName: part.filename,
          source,
          limits,
          idempotencyKey,
        });
      } finally {
        part.file.unpipe(source);
        if (!part.file.readableEnded) part.file.resume();
      }

      const [batch, rejections] = await Promise.all([
        getBatch(prisma, auth.organizationId, result.batchId),
        listRejections(prisma, auth.organizationId, result.batchId, { limit: PREVIEW_REJECTIONS }),
      ]);
      if (!batch) throw new AppError('internal_error', 'The batch could not be read back.');
      const body: UploadResultDto = { batch, replayed: result.replayed, rejectionsPreview: rejections?.items ?? [] };
      return reply.code(result.replayed ? 200 : 201).send(body);
    },
  );

  app.get('/v1/ingestion/batches', { preHandler: read }, async (request) => {
    return listBatches(prisma, sessionOf(request).organizationId, PageQuery.parse(request.query));
  });

  app.get('/v1/ingestion/batches/:id', { preHandler: read }, async (request) => {
    const { id } = IdParams.parse(request.params);
    const batch = Uuid.safeParse(id).success ? await getBatch(prisma, sessionOf(request).organizationId, id) : null;
    if (!batch) throw new AppError('not_found', 'Batch not found.');
    return batch;
  });

  app.get('/v1/ingestion/batches/:id/rejections', { preHandler: read }, async (request) => {
    const { id } = IdParams.parse(request.params);
    const page = PageQuery.parse(request.query);
    const result = Uuid.safeParse(id).success ? await listRejections(prisma, sessionOf(request).organizationId, id, page) : null;
    if (!result) throw new AppError('not_found', 'Batch not found.');
    return result;
  });
  done();
};
