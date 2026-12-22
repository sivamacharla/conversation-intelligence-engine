import { createHash } from 'node:crypto';
import type { InputFormat } from '@cie/contracts';
import { detectFormat } from './detect';
import { IngestionFileError } from './errors';
import type { IngestionLimits } from './limits';
import { parseCsv } from './parse-csv';
import { parseJsonl } from './parse-jsonl';
import { mergeCounts, type RedactionCounts } from './redact';
import { normalizeRecord } from './record';
import type { CommittedCounts, IngestionSink, NormalizedConversation, ParsedRow, PersistChunkResult, RowRejection } from './types';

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
  /** Set once the whole source has been read (also when a later step failed). */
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

const progressByError = new WeakMap<object, IngestionSummary>();

/**
 * The counts reached before `error` stopped ingestion. Only `accepted`, `segments` and committed
 * rejections are durable; use the database counters for what was actually stored.
 */
export function progressOf(error: unknown): IngestionSummary | undefined {
  return typeof error === 'object' && error !== null ? progressByError.get(error) : undefined;
}

/**
 * Streams a transcript file through detection, parsing, validation, redaction and segmentation, and
 * writes accepted conversations and row rejections to the sink in chunks. Memory use is bounded by
 * `chunkSize`, `maxLineBytes` and the per-batch map of external ID to content hash.
 *
 * Every sink write carries the counters that become true when it commits, so a sink can store them
 * in the same transaction (the counters then always match the committed rows, even after a crash).
 *
 * Any error is re-thrown; `progressOf(error)` (and, for IngestionFileError, `error.progress`) holds
 * the counts reached.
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
  let sourceDone = false;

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
    sourceDone = true;
  }

  const pending: NormalizedConversation[] = [];
  const rejections: RowRejection[] = [];
  /** Rows the queued rejections stand for (the row-limit rejection stands for many rows). */
  let queuedRejectedRows = 0;
  /** Rejected rows whose rejection records are committed. */
  let committedRejected = 0;
  const seenInBatch = new Map<string, string>();
  let overflowRows = 0;
  let firstOverflowRow = 0;

  const committedCounts = (): CommittedCounts => ({
    totalRows: summary.totalRows,
    accepted: summary.accepted,
    duplicates: summary.duplicates,
    rejected: committedRejected,
    segments: summary.segments,
    redactionCounts: { ...summary.redactionCounts },
  });

  const flushRejections = async () => {
    if (!rejections.length) return;
    const weight = queuedRejectedRows;
    const next = { ...committedCounts(), rejected: committedRejected + weight };
    await sink.recordRejections(rejections.slice(), next);
    rejections.length = 0;
    queuedRejectedRows = 0;
    committedRejected += weight;
  };
  const reject = async (rejection: RowRejection, rows = 1) => {
    summary.rejected += rows;
    rejections.push(rejection);
    queuedRejectedRows += rows;
    if (rejections.length >= rejectionFlushSize) await flushRejections();
  };
  const flushRecords = async () => {
    if (!pending.length) return;
    const batch = pending.slice();
    // What the counters will be if this chunk commits with `result`.
    const project = (result: PersistChunkResult): CommittedCounts => {
      const next = committedCounts();
      const inserted = new Set(result.insertedExternalIds);
      for (const record of batch) {
        if (!inserted.has(record.externalId)) continue;
        next.accepted++;
        next.segments += record.segments.length;
        mergeCounts(next.redactionCounts, record.redactionCounts);
      }
      next.duplicates += result.duplicates;
      if (result.conflictsPersisted) next.rejected += result.conflicts.length;
      return next;
    };
    const result = await sink.persistChunk(batch, project);
    pending.length = 0;
    const applied = project(result);
    summary.accepted = applied.accepted;
    summary.segments = applied.segments;
    summary.redactionCounts = applied.redactionCounts;
    summary.duplicates = applied.duplicates;
    if (result.conflictsPersisted) {
      summary.rejected += result.conflicts.length;
      committedRejected += result.conflicts.length;
    } else {
      for (const conflict of result.conflicts) await reject(conflict);
    }
  };

  try {
    const iterator = metered()[Symbol.asyncIterator]();
    const head: Buffer[] = [];
    let headBytes = 0;
    // Read until SNIFF_BYTES past the first non-whitespace byte (or the end), so a file that starts
    // with a lot of whitespace is still recognised (Phase B). The whitespace is kept for parsing,
    // which keeps row numbers right; how much can be buffered is bounded by the upload limit.
    let significant = -1;
    while (significant < 0 || headBytes - significant < SNIFF_BYTES) {
      const next = await iterator.next();
      if (next.done) break;
      if (significant < 0) {
        for (let i = 0; i < next.value.length; i++) {
          const at = headBytes + i;
          const byte = next.value[i]!;
          const bom = at < 3 && byte === [0xef, 0xbb, 0xbf][at];
          if (!bom && byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
            significant = at;
            break;
          }
        }
      }
      head.push(next.value);
      headBytes += next.value.length;
    }
    const all = Buffer.concat(head);
    const sniffEnd = significant < 0 ? all.length : Math.min(all.length, significant + SNIFF_BYTES);
    const detected = detectFormat(all.subarray(0, sniffEnd), options.fileName);
    if (!detected.ok) throw new IngestionFileError(detected.code, detected.message);
    summary.format = detected.format;

    async function* replay(): AsyncGenerator<Buffer> {
      yield* head;
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value;
    }
    const rows: AsyncGenerator<ParsedRow> =
      detected.format === 'csv' ? parseCsv(replay(), limits) : parseJsonl(replay(), limits);

    // Normalising and redacting a large row is synchronous CPU work; yield to the event loop after
    // ~15 ms of it so other requests on this process are not stalled (Phase C: a 200,000-character
    // transcript held the loop for ~600 ms).
    let busySince = performance.now();
    for await (const row of rows) {
      if (performance.now() - busySince > 15) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        busySince = performance.now();
      }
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
    if (summary.totalRows === 0) {
      // A header-only CSV (or JSONL with nothing but blank lines after a first line) has no rows to
      // ingest; reported like an empty file, the same for both formats.
      throw new IngestionFileError('invalid_file', 'The file has no data rows.');
    }
    if (overflowRows > 0) {
      await reject(
        {
          rowNumber: firstOverflowRow,
          externalId: null,
          code: 'row_limit_exceeded',
          field: null,
          message: `${overflowRows} row(s) beyond the ${limits.maxRows}-row limit were not processed`,
        },
        overflowRows,
      );
    }
    await flushRejections();
    summary.fileSha256 = hash.digest('hex');
    return summary;
  } catch (error) {
    // Rejections found before the failure are still worth keeping; a failure here is ignored so
    // the original error is reported.
    await flushRejections().catch(() => undefined);
    if (sourceDone && summary.fileSha256 === null) summary.fileSha256 = hash.digest('hex');
    const progress = { ...summary, redactionCounts: { ...summary.redactionCounts } };
    if (typeof error === 'object' && error !== null) progressByError.set(error, progress);
    if (error instanceof IngestionFileError) error.progress = progress;
    throw error;
  }
}
