import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { AppError, SCHEMA_VERSION } from '@cie/contracts';
import {
  IngestionFileError,
  ingestStream,
  PARSER_VERSION,
  REDACTION_VERSION,
  scrubPii,
  type IngestionLimits,
  type IngestionSummary,
} from '@cie/ingestion';
import type { Prisma, PrismaClient } from '@prisma/client';
import { isUniqueViolation } from './client';
import { createPrismaIngestionSink } from './ingestion-sink';
import { transitionBatch } from './transitions';

export interface RunIngestionInput {
  organizationId: string;
  userId: string | null;
  fileName: string | null;
  source: AsyncIterable<Buffer | string>;
  limits: IngestionLimits;
  idempotencyKey?: string | null;
  chunkSize?: number;
}

export interface RunIngestionResult {
  batchId: string;
  replayed: boolean;
}

/** File names can carry personal data, so they are reduced to a redacted base name. */
export function sanitizeFileName(fileName: string | null): string | null {
  if (!fileName) return null;
  // eslint-disable-next-line no-control-regex
  const base = basename(fileName.replace(/\\/g, '/')).replace(/[\u0000-\u001F\u007F]/g, '').trim();
  return base ? scrubPii(base).slice(0, 255) : null;
}

function countsFrom(summary: IngestionSummary): Prisma.IngestionBatchUpdateManyMutationInput {
  return {
    format: summary.format,
    byteSize: summary.byteSize,
    fileSha256: summary.fileSha256,
    totalRows: summary.totalRows,
    acceptedCount: summary.accepted,
    duplicateCount: summary.duplicates,
    rejectedCount: summary.rejected,
    segmentCount: summary.segments,
    redactionCounts: summary.redactionCounts,
  };
}

/**
 * Creates a batch, streams the file into it, and moves the batch through its state machine.
 *
 * - With an Idempotency-Key that was already used, the original batch is returned. If the stored
 *   file hash differs from this upload's, a 409 is raised instead.
 * - Whole-file errors mark the batch `failed` (so it stays visible) and are re-thrown as AppError.
 */
export async function runIngestionBatch(prisma: PrismaClient, input: RunIngestionInput): Promise<RunIngestionResult> {
  const { organizationId, idempotencyKey } = input;

  const replay = async (existing: { id: string; fileSha256: string | null }): Promise<RunIngestionResult> => {
    const hash = createHash('sha256');
    for await (const chunk of input.source) hash.update(chunk);
    if (existing.fileSha256 && existing.fileSha256 !== hash.digest('hex')) {
      throw new AppError('idempotency_key_reused', 'This Idempotency-Key was already used for a different file.', {
        batchId: existing.id,
      });
    }
    return { batchId: existing.id, replayed: true };
  };
  const findByKey = (key: string) =>
    prisma.ingestionBatch.findUnique({
      where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: key } },
      select: { id: true, fileSha256: true },
    });

  if (idempotencyKey) {
    const existing = await findByKey(idempotencyKey);
    if (existing) return replay(existing);
  }

  let batchId: string;
  try {
    const batch = await prisma.ingestionBatch.create({
      data: {
        organizationId,
        createdByUserId: input.userId,
        fileName: sanitizeFileName(input.fileName),
        idempotencyKey: idempotencyKey ?? null,
        schemaVersion: SCHEMA_VERSION,
        parserVersion: PARSER_VERSION,
        redactionVersion: REDACTION_VERSION,
      },
      select: { id: true },
    });
    batchId = batch.id;
  } catch (error) {
    if (idempotencyKey && isUniqueViolation(error)) {
      const existing = await findByKey(idempotencyKey);
      if (existing) return replay(existing);
    }
    throw error;
  }

  const target = { id: batchId, organizationId };
  await transitionBatch(prisma, target, 'processing', { startedAt: new Date() });
  try {
    const summary = await ingestStream({
      source: input.source,
      fileName: input.fileName,
      limits: input.limits,
      sink: createPrismaIngestionSink(prisma, { organizationId, batchId }),
      chunkSize: input.chunkSize,
    });
    await transitionBatch(prisma, target, summary.rejected > 0 ? 'completed_with_errors' : 'completed', {
      ...countsFrom(summary),
      completedAt: new Date(),
    });
    return { batchId, replayed: false };
  } catch (error) {
    const fileError = error instanceof IngestionFileError ? error : null;
    const progress = fileError?.progress as IngestionSummary | undefined;
    await transitionBatch(prisma, target, 'failed', {
      ...(progress ? countsFrom(progress) : {}),
      errorCode: fileError?.code ?? 'internal_error',
      errorMessage: fileError?.message ?? 'Ingestion stopped because of an internal error.',
      completedAt: new Date(),
    });
    if (fileError) throw new AppError(fileError.code, fileError.message, { batchId });
    throw error;
  }
}
