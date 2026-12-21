import { createHash } from 'node:crypto';
import type { InputFormat } from '@cie/contracts';
import { detectFormat } from './detect';
import { IngestionFileError } from './errors';
import type { IngestionLimits } from './limits';
import { parseCsv } from './parse-csv';
import { parseJsonl } from './parse-jsonl';
import { mergeCounts, type RedactionCounts } from './redact';
import { normalizeRecord } from './record';
import type { IngestionSink, NormalizedConversation, ParsedRow, RowRejection } from './types';

export interface IngestOptions {
  source: AsyncIterable<Buffer | string>;
  fileName?: string | null;
  limits: IngestionLimits;
  sink: IngestionSink;
  /** Valid conversations per database transaction. */
  chunkSize?: number;
  /** Rejections per write. */
  rejectionFlushSize?: number;
}

export interface IngestionSummary {
  format: InputFormat | null;
  byteSize: number;
  fileSha256: string | null;
  totalRows: number;
  accepted: number;
  duplicates: number;
  rejected: number;
  segments: number;
  redactionCounts: RedactionCounts;
}

/** Enough for magic numbers, a NUL-byte check and the first significant character. */
const SNIFF_BYTES = 1024;

/**
 * Streams a transcript file through detection, parsing, validation, redaction and segmentation, and
 * writes accepted conversations and row rejections to the sink in chunks. Memory use is bounded by
 * `chunkSize`, `maxLineBytes` and the per-batch map of external ID to content hash.
 *
 * Throws IngestionFileError for whole-file problems. `error.progress` then holds the counts reached,
 * because earlier chunks may already be committed.
 */
export async function ingestStream(options: IngestOptions): Promise<IngestionSummary> {
  const { limits, sink } = options;
  const chunkSize = options.chunkSize ?? 250;
  const rejectionFlushSize = options.rejectionFlushSize ?? 500;
  const hash = createHash('sha256');
  const summary: IngestionSummary = {
    format: null,
    byteSize: 0,
    fileSha256: null,
    totalRows: 0,
    accepted: 0,
    duplicates: 0,
    rejected: 0,
    segments: 0,
    redactionCounts: {},
  };

  async function* metered(): AsyncGenerator<Buffer> {
    for await (const chunk of options.source) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      summary.byteSize += buf.length;
      if (summary.byteSize > limits.maxUploadBytes) {
        throw new IngestionFileError('payload_too_large', `The file exceeds the ${limits.maxUploadBytes}-byte limit.`);
      }
      hash.update(buf);
      yield buf;
    }
  }

  const pending: NormalizedConversation[] = [];
  const rejections: RowRejection[] = [];
  const seenInBatch = new Map<string, string>();
  let overflowRows = 0;
  let firstOverflowRow = 0;

  const flushRejections = async () => {
    if (!rejections.length) return;
    await sink.recordRejections(rejections.splice(0, rejections.length));
  };
  const reject = async (rejection: RowRejection) => {
    summary.rejected++;
    rejections.push(rejection);
    if (rejections.length >= rejectionFlushSize) await flushRejections();
  };
  const flushRecords = async () => {
    if (!pending.length) return;
    const batch = pending.splice(0, pending.length);
    const result = await sink.persistChunk(batch);
    const inserted = new Set(result.insertedExternalIds);
    for (const record of batch) {
      if (!inserted.has(record.externalId)) continue;
      summary.accepted++;
      summary.segments += record.segments.length;
      mergeCounts(summary.redactionCounts, record.redactionCounts);
    }
    summary.duplicates += result.duplicates;
    for (const conflict of result.conflicts) await reject(conflict);
  };

  try {
    const iterator = metered()[Symbol.asyncIterator]();
    const head: Buffer[] = [];
    let headBytes = 0;
    while (headBytes < SNIFF_BYTES) {
      const next = await iterator.next();
      if (next.done) break;
      head.push(next.value);
      headBytes += next.value.length;
    }
    const detected = detectFormat(Buffer.concat(head).subarray(0, SNIFF_BYTES), options.fileName);
    if (!detected.ok) throw new IngestionFileError(detected.code, detected.message);
    summary.format = detected.format;

    async function* replay(): AsyncGenerator<Buffer> {
      yield* head;
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value;
    }
    const rows: AsyncGenerator<ParsedRow> =
      detected.format === 'csv' ? parseCsv(replay(), limits) : parseJsonl(replay(), limits);

    for await (const row of rows) {
      summary.totalRows++;
      const rowNumber = row.kind === 'record' ? row.raw.rowNumber : row.rejection.rowNumber;
      if (summary.totalRows > limits.maxRows) {
        if (overflowRows === 0) firstOverflowRow = rowNumber;
        overflowRows++;
        continue;
      }
      if (row.kind === 'rejection') {
        await reject(row.rejection);
        continue;
      }
      const result = normalizeRecord(row.raw, limits);
      if (!result.ok) {
        await reject(result.rejection);
        continue;
      }
      const record = result.value;
      const seenHash = seenInBatch.get(record.externalId);
      if (seenHash !== undefined) {
        if (seenHash === record.contentHash) {
          summary.duplicates++;
        } else {
          await reject({
            rowNumber: record.rowNumber,
            externalId: record.externalId,
            code: 'duplicate_in_batch_conflict',
            field: 'external_id',
            message: 'external_id appears earlier in this file with different content',
          });
        }
        continue;
      }
      seenInBatch.set(record.externalId, record.contentHash);
      pending.push(record);
      if (pending.length >= chunkSize) await flushRecords();
    }
    await flushRecords();
    if (overflowRows > 0) {
      summary.rejected += overflowRows - 1;
      await reject({
        rowNumber: firstOverflowRow,
        externalId: null,
        code: 'row_limit_exceeded',
        field: null,
        message: `${overflowRows} row(s) beyond the ${limits.maxRows}-row limit were not processed`,
      });
    }
    await flushRejections();
    summary.fileSha256 = hash.digest('hex');
    return summary;
  } catch (error) {
    if (error instanceof IngestionFileError) {
      await flushRejections().catch(() => undefined);
      error.progress = { ...summary };
    }
    throw error;
  }
}
