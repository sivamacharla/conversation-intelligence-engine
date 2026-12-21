export const PARSER_VERSION = 'parse-v1';

export interface IngestionLimits {
  /** Whole upload, in bytes. */
  maxUploadBytes: number;
  /** Data rows (CSV records or non-blank JSONL lines) per batch. */
  maxRows: number;
  /** Bytes per JSONL line or CSV record. */
  maxLineBytes: number;
  /** Characters per conversation before segmentation. */
  maxTranscriptChars: number;
  /** Segments per conversation after splitting long turns. */
  maxSegments: number;
  /** Longer turns are split at sentence or word boundaries. */
  maxSegmentChars: number;
}

export const DEFAULT_LIMITS: IngestionLimits = {
  maxUploadBytes: 25 * 1024 * 1024,
  maxRows: 20_000,
  maxLineBytes: 1024 * 1024,
  maxTranscriptChars: 200_000,
  maxSegments: 2_000,
  maxSegmentChars: 1_500,
};

export const ACCEPTED_EXTENSIONS = ['.csv', '.jsonl', '.ndjson'] as const;
