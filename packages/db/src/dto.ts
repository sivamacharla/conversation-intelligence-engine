import type {
  ConversationDetailDto,
  ConversationSummaryDto,
  IngestionBatchDto,
  IngestionRejectionDto,
  RejectionCode,
  SegmentDto,
} from '@cie/contracts';
import type { Conversation, IngestionBatch, IngestionRejection, Prisma, TranscriptSegment } from '@prisma/client';

export function countsRecord(value: Prisma.JsonValue): Record<string, number> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) if (typeof count === 'number') out[key] = count;
  return out;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export type BatchWithCreator = IngestionBatch & { createdBy: { id: string; email: string } | null };

export function toBatchDto(b: BatchWithCreator): IngestionBatchDto {
  return {
    id: b.id,
    status: b.status,
    format: b.format,
    fileName: b.fileName,
    byteSize: b.byteSize,
    fileSha256: b.fileSha256,
    counts: {
      totalRows: b.totalRows,
      accepted: b.acceptedCount,
      duplicates: b.duplicateCount,
      rejected: b.rejectedCount,
      segments: b.segmentCount,
    },
    redactions: countsRecord(b.redactionCounts),
    error: b.errorCode ? { code: b.errorCode, message: b.errorMessage ?? '' } : null,
    retryOf: b.retryOfBatchId,
    versions: { schema: b.schemaVersion, parser: b.parserVersion, redaction: b.redactionVersion },
    createdBy: b.createdBy ? { id: b.createdBy.id, email: b.createdBy.email } : null,
    createdAt: b.createdAt.toISOString(),
    startedAt: iso(b.startedAt),
    completedAt: iso(b.completedAt),
  };
}

export function toRejectionDto(r: IngestionRejection): IngestionRejectionDto {
  return {
    rowNumber: r.rowNumber,
    externalId: r.externalId,
    code: r.code as RejectionCode,
    field: r.field,
    message: r.message,
  };
}

export type ConversationSummaryRow = Pick<
  Conversation,
  | 'id'
  | 'externalId'
  | 'startedAt'
  | 'sourceTimezone'
  | 'product'
  | 'region'
  | 'team'
  | 'channel'
  | 'segmentCount'
  | 'charCount'
  | 'batchId'
  | 'preview'
  | 'redactionCounts'
>;

export const conversationSummarySelect = {
  id: true,
  externalId: true,
  startedAt: true,
  sourceTimezone: true,
  product: true,
  region: true,
  team: true,
  channel: true,
  segmentCount: true,
  charCount: true,
  batchId: true,
  preview: true,
  redactionCounts: true,
} as const satisfies Prisma.ConversationSelect;

export function toConversationSummary(c: ConversationSummaryRow): ConversationSummaryDto {
  return {
    id: c.id,
    externalId: c.externalId,
    startedAt: c.startedAt.toISOString(),
    sourceTimezone: c.sourceTimezone,
    product: c.product,
    region: c.region,
    team: c.team,
    channel: c.channel,
    segmentCount: c.segmentCount,
    charCount: c.charCount,
    batchId: c.batchId,
    preview: c.preview,
    redactions: countsRecord(c.redactionCounts),
  };
}

/** Stored mask spans, checked against the segment text; null when not recorded or not well formed. */
export function spansOf(value: Prisma.JsonValue, text: string): SegmentDto['redactions'] {
  if (!Array.isArray(value)) return null;
  const spans: NonNullable<SegmentDto['redactions']> = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const { type, start, end } = item as Record<string, unknown>;
    if (typeof type !== 'string' || !Number.isInteger(start) || !Number.isInteger(end)) return null;
    const [s, e] = [start as number, end as number];
    if (s < 0 || e <= s || e > text.length || text.slice(s, e) !== `[${type}]`) return null;
    spans.push({ type, start: s, end: e });
  }
  return spans;
}

export function toSegmentDto(s: TranscriptSegment): SegmentDto {
  return {
    id: s.id,
    index: s.segmentIndex,
    speaker: s.speaker,
    speakerLabel: s.speakerLabel,
    text: s.text,
    charStart: s.charStart,
    charEnd: s.charEnd,
    startMs: s.startMs,
    redactions: s.redactions === null ? null : spansOf(s.redactions, s.text),
  };
}

export function toConversationDetail(c: Conversation & { segments: TranscriptSegment[] }): ConversationDetailDto {
  return {
    ...toConversationSummary(c),
    transcriptText: c.transcriptText,
    segments: c.segments.map(toSegmentDto),
    contentHash: c.contentHash,
    versions: { schema: c.schemaVersion, redaction: c.redactionVersion },
    createdAt: c.createdAt.toISOString(),
  };
}
