import { z } from 'zod';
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
  totalRows: z.number().int(),
  accepted: z.number().int(),
  duplicates: z.number().int(),
  rejected: z.number().int(),
  segments: z.number().int(),
});
export type IngestionCountsDto = z.infer<typeof IngestionCountsDto>;

export const IngestionBatchDto = z.object({
  id: z.string(),
  status: IngestionBatchStatusSchema,
  format: InputFormat.nullable(),
  fileName: z.string().nullable(),
  byteSize: z.number().int(),
  fileSha256: z.string().nullable(),
  counts: IngestionCountsDto,
  redactions: z.record(z.string(), z.number().int()),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  /** Set when this batch is a retry that took over the Idempotency-Key of an earlier failed batch. */
  retryOf: z.string().nullable(),
  versions: z.object({ schema: z.string(), parser: z.string(), redaction: z.string() }),
  createdBy: z.object({ id: z.string(), email: z.string() }).nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});
export type IngestionBatchDto = z.infer<typeof IngestionBatchDto>;

export const IngestionRejectionDto = z.object({
  rowNumber: z.number().int(),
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
