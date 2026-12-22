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
  /** True if the sink already stored `conflicts` as rejections in the chunk's own transaction. */
  conflictsPersisted?: boolean;
}

/** Batch counters as they stand once a sink write commits. */
export interface CommittedCounts {
  /** Rows read so far (at least accepted + duplicates + rejected). */
  totalRows: number;
  accepted: number;
  duplicates: number;
  rejected: number;
  segments: number;
  redactionCounts: RedactionCounts;
}

/**
 * Persistence port. The database package implements it; tests use an in-memory sink.
 *
 * `project` (for a chunk) and `committed` (for rejections) give the counters that are true once the
 * write commits, so a transactional sink can store them atomically with the rows.
 */
export interface IngestionSink {
  persistChunk(records: NormalizedConversation[], project?: (result: PersistChunkResult) => CommittedCounts): Promise<PersistChunkResult>;
  recordRejections(rejections: RowRejection[], committed?: CommittedCounts): Promise<void>;
}
