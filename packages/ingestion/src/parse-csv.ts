import { Readable } from 'node:stream';
import { CsvError, parse, type Info } from 'csv-parse';
import { IngestionFileError } from './errors';
import type { IngestionLimits } from './limits';
import type { ParsedRow, RowRejection } from './types';
import { INVALID_UTF8_MARK, markInvalidUtf8 } from './utf8';

const REQUIRED = ['external_id', 'started_at', 'transcript'] as const;
const HEADER_ALIASES: Readonly<Record<string, string>> = {
  id: 'external_id',
  externalid: 'external_id',
  conversation_id: 'external_id',
  call_id: 'external_id',
  timestamp: 'started_at',
  datetime: 'started_at',
  date: 'started_at',
  start_time: 'started_at',
  created_at: 'started_at',
  text: 'transcript',
  transcript_text: 'transcript',
  tz: 'timezone',
  time_zone: 'timezone',
};

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Columns the pipeline reads. Two header cells mapping to one of these fail the file (D16). */
const KNOWN_COLUMNS = new Set<string>([...REQUIRED, 'timezone', 'product', 'region', 'team', 'channel', 'segments']);

class HeaderError extends Error {}

export function normalizeHeader(header: unknown[]): string[] {
  const columns = header.map((h, i) => {
    const key = (typeof h === 'string' || typeof h === 'number' ? String(h) : '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    // Header names become object keys; never let a column name address an object's prototype.
    if (UNSAFE_KEYS.has(key)) return `ignored_column_${i + 1}`;
    return Object.hasOwn(HEADER_ALIASES, key) ? HEADER_ALIASES[key]! : key;
  });
  const duplicates = columns.filter((c, i) => c && columns.indexOf(c) !== i && KNOWN_COLUMNS.has(c));
  if (duplicates.length) {
    throw new HeaderError(`CSV header maps more than one column to: ${[...new Set(duplicates)].join(', ')}`);
  }
  const missing = REQUIRED.filter((r) => !columns.includes(r));
  if (missing.length) throw new HeaderError(`CSV header is missing required column(s): ${missing.join(', ')}`);
  return columns;
}

function rejectionFor(error: CsvError, limits: IngestionLimits): RowRejection {
  const rowNumber = typeof (error as { lines?: unknown }).lines === 'number' ? (error as unknown as { lines: number }).lines : 0;
  const base = { rowNumber, externalId: null, field: null };
  switch (error.code) {
    case 'CSV_MAX_RECORD_SIZE':
      return { ...base, code: 'line_too_long', message: `row exceeds ${limits.maxLineBytes} bytes` };
    case 'CSV_RECORD_INCONSISTENT_COLUMNS':
    case 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH':
      return { ...base, code: 'malformed_csv_row', message: 'row has a different number of columns than the header' };
    case 'CSV_QUOTE_NOT_CLOSED':
      return { ...base, code: 'malformed_csv_row', message: 'a quoted field is never closed; the rest of the file was not processed' };
    case 'CSV_INVALID_CLOSING_QUOTE':
    case 'CSV_NON_TRIMABLE_CHAR_AFTER_CLOSING_QUOTE':
      return { ...base, code: 'malformed_csv_row', message: 'unexpected characters after a closing quote' };
    default:
      return { ...base, code: 'malformed_csv_row', message: 'row could not be parsed as CSV' };
  }
}

/**
 * Streams CSV records. Malformed rows are skipped and reported; a malformed header fails the file.
 * A parse error that ends the stream (such as an unclosed quote) is reported as a rejection, and the
 * rows before it are kept.
 */
export async function* parseCsv(source: AsyncIterable<Buffer>, limits: IngestionLimits): AsyncGenerator<ParsedRow> {
  const skipped: RowRejection[] = [];
  let headerError: HeaderError | null = null;
  const parser = parse({
    bom: true,
    columns: (header: unknown[]) => {
      try {
        return normalizeHeader(header);
      } catch (error) {
        if (error instanceof HeaderError) headerError = error;
        throw error;
      }
    },
    skip_empty_lines: true,
    skip_records_with_error: true,
    max_record_size: limits.maxLineBytes,
    info: true,
  });
  parser.on('skip', (error: CsvError) => skipped.push(rejectionFor(error, limits)));
  const input = Readable.from(markInvalidUtf8(source));
  input.on('error', (error) => parser.destroy(error));
  input.pipe(parser);

  try {
    for await (const item of parser as AsyncIterable<{ record: Record<string, string>; info: Info }>) {
      while (skipped.length) yield { kind: 'rejection', rejection: skipped.shift()! };
      // Only columns that are read count: an ignored column is never stored, so its bytes do not matter.
      if (Object.entries(item.record).some(([k, v]) => KNOWN_COLUMNS.has(k) && typeof v === 'string' && v.includes(INVALID_UTF8_MARK))) {
        // Same treatment as a JSONL line with invalid bytes: the row is rejected, nothing is guessed.
        yield {
          kind: 'rejection',
          rejection: { rowNumber: item.info.lines, externalId: null, code: 'malformed_csv_row', field: null, message: 'row is not valid UTF-8' },
        };
        continue;
      }
      yield { kind: 'record', raw: { rowNumber: item.info.lines, fields: item.record } };
    }
  } catch (error) {
    if (headerError) throw new IngestionFileError('invalid_file', (headerError as HeaderError).message);
    if (error instanceof IngestionFileError) throw error;
    if (error instanceof CsvError) {
      skipped.push(rejectionFor(error, limits));
    } else {
      throw error;
    }
  } finally {
    input.unpipe(parser);
    input.destroy();
  }
  while (skipped.length) yield { kind: 'rejection', rejection: skipped.shift()! };
}
