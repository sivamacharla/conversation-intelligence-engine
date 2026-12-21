import type { RejectionCode } from '@cie/contracts';
import type { RedactionCounts } from './redact';
import type { PreparedSegment } from './segment';

export interface RowRejection {
  /** Source line number (1-based; the CSV header is line 1). */
  rowNumber: number;
  /** Only set when the external ID itself passed validation. */
  externalId: string | null;
  code: RejectionCode;
  field: string | null;
  /** Describes the problem. Never contains the rejected value. */
  message: string;
}

export interface RawRecord {
  rowNumber: number;
  fields: Record<string, unknown>;
}

export type ParsedRow = { kind: 'record'; raw: RawRecord } | { kind: 'rejection'; rejection: RowRejection };

export interface NormalizedConversation {
  rowNumber: number;
  externalId: string;
  startedAt: Date;
  sourceTimezone: string;
  product: string | null;
  region: string | null;
  team: string | null;
  channel: string | null;
  segments: PreparedSegment[];
  transcriptText: string;
  /** SHA-256 of the canonical record before redaction; identity for dedupe. */
  contentHash: string;
  redactionCounts: RedactionCounts;
}

export interface PersistChunkResult {
  insertedExternalIds: string[];
  duplicates: number;
  conflicts: RowRejection[];
}

/** Persistence port. The database package implements it; tests use an in-memory sink. */
export interface IngestionSink {
  persistChunk(records: NormalizedConversation[]): Promise<PersistChunkResult>;
  recordRejections(rejections: RowRejection[]): Promise<void>;
}
