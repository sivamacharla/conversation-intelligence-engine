import { z } from 'zod';
import { Count, Instant } from './common';
import { INGESTION_BATCH_STATUSES } from './state-machine';

export const INPUT_FORMATS = ['csv', 'jsonl'] as const;
export const InputFormat = z.enum(INPUT_FORMATS);
export type InputFormat = z.infer<typeof InputFormat>;

export const IngestionBatchStatusSchema = z.enum(INGESTION_BATCH_STATUSES);

/** Row-level rejection reasons. Rejection messages never echo the offending value. */
export const REJECTION_CODES = [
  'malformed_csv_row',
  'malformed_json',
  'duplicate_key',
  'line_too_long',
  'not_an_object',
  'missing_field',
  'invalid_field',
  'invalid_external_id',
  'invalid_timestamp',
  'ambiguous_transcript',
  'empty_transcript',
  'transcript_too_long',
  'too_many_segments',
  'duplicate_in_batch_conflict',
  'external_id_conflict',
  'conversation_deleted',
  'row_limit_exceeded',
] as const;
export const RejectionCode = z.enum(REJECTION_CODES);
export type RejectionCode = z.infer<typeof RejectionCode>;

export const IngestionLimitsDto = z.object({
  maxUploadBytes: z.number().int(),
  maxRows: z.number().int(),
  maxLineBytes: z.number().int(),
  maxTranscriptChars: z.number().int(),
  maxSegments: z.number().int(),
  maxSegmentChars: z.number().int(),
  acceptedExtensions: z.array(z.string()),
});
export type IngestionLimitsDto = z.infer<typeof IngestionLimitsDto>;

export const IngestionCountsDto = z.object({
  totalRows: Count,
  accepted: Count,
  duplicates: Count,
  rejected: Count,
  segments: Count,
});
export type IngestionCountsDto = z.infer<typeof IngestionCountsDto>;

export const IngestionBatchDto = z.object({
  id: z.string(),
  status: IngestionBatchStatusSchema,
  format: InputFormat.nullable(),
  fileName: z.string().nullable(),
  byteSize: Count,
  fileSha256: z.string().nullable(),
  counts: IngestionCountsDto,
  redactions: z.record(z.string(), Count),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  /** Set when this batch is a retry that took over the Idempotency-Key of an earlier failed batch. */
  retryOf: z.string().nullable(),
  versions: z.object({ schema: z.string(), parser: z.string(), redaction: z.string() }),
  createdBy: z.object({ id: z.string(), email: z.string() }).nullable(),
  createdAt: Instant,
  startedAt: Instant.nullable(),
  completedAt: Instant.nullable(),
});
export type IngestionBatchDto = z.infer<typeof IngestionBatchDto>;

export const IngestionRejectionDto = z.object({
  rowNumber: Count,
  externalId: z.string().nullable(),
  code: RejectionCode,
  field: z.string().nullable(),
  message: z.string(),
});
export type IngestionRejectionDto = z.infer<typeof IngestionRejectionDto>;

export const UploadResultDto = z.object({
  batch: IngestionBatchDto,
  replayed: z.boolean(),
  rejectionsPreview: z.array(IngestionRejectionDto),
});
export type UploadResultDto = z.infer<typeof UploadResultDto>;

/** An upload stored by the API and ingested by the worker (POST /v1/ingestion/jobs). */
export const IngestionJobDto = z.object({
  id: z.string(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
  fileName: z.string().nullable(),
  byteSize: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  batchId: z.string().nullable(),
  errorCode: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  /** Bytes read so far, for progress. */
  processedBytes: z.number().int().nonnegative().default(0),
});
export type IngestionJobDto = z.infer<typeof IngestionJobDto>;
