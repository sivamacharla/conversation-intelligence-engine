import { createHash, type Hash } from 'node:crypto';
import { basename } from 'node:path';
import { AppError, SCHEMA_VERSION, type ErrorCode } from '@cie/contracts';
import {
  fileExtension,
  IngestionFileError,
  ingestStream,
  PARSER_VERSION,
  progressOf,
  REDACTION_VERSION,
  scrubPii,
  type IngestionLimits,
  type IngestionSummary,
} from '@cie/ingestion';
import type { IngestionBatch, Prisma, PrismaClient } from '@prisma/client';
import { isUniqueViolation } from './client';
import {
  AuthorizationRevokedError,
  BatchNotActiveError,
  createPrismaIngestionSink,
  type RetryInfo,
  type UploaderGuard,
} from './ingestion-sink';
import { INTERRUPTED_CODE, INTERRUPTED_MESSAGE, reconcileStaleBatches, touchBatch } from './reconcile';
import { transitionBatch } from './transitions';

/** Bytes fingerprinted early (`head_sha256`) so an interrupted upload can be compared on retry. */
export const HEAD_BYTES = 64 * 1024;
export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_IDEMPOTENCY_WAIT_MS = 5_000;
const POLL_MS = 100;
/** Returned by UploadReader.readAll when the upload is over the size limit. */
const TOO_LARGE = Symbol('too_large');

/** Failures caused by the file itself: retrying the same file fails the same way. */
const FILE_FAILURES = new Set<string>(['unsupported_media_type', 'invalid_file', 'payload_too_large']);

/** Raised by the caller (the HTTP route) when the client disconnects before the upload finished. */
export class UploadInterruptedError extends Error {
  constructor() {
    super('The client disconnected before the upload finished.');
    this.name = 'UploadInterruptedError';
  }
}

export interface RunIngestionInput {
  organizationId: string;
  userId: string | null;
  fileName: string | null;
  source: AsyncIterable<Buffer | string>;
  limits: IngestionLimits;
  idempotencyKey?: string | null;
  chunkSize?: number;
  /** Re-checked inside every write transaction; a revoked uploader stops at the next boundary. */
  guard?: UploaderGuard;
  /** When the file was received, if that was before this call (a stored upload). */
  receivedAt?: Date;
  /** Lease of the running batch; once its heartbeat is older than this, any process may fail it. */
  leaseMs?: number;
  /** How long a request whose key belongs to a running batch waits for it before answering 409. */
  idempotencyWaitMs?: number;
  onRetry?: (info: RetryInfo) => void;
}

export interface RunIngestionResult {
  batchId: string;
  replayed: boolean;
  /** Set when this request recovered an earlier failed batch with the same key. */
  retryOf: string | null;
}

/** File names can carry personal data, so they are reduced to a redacted base name. */
const fileNameGraphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
/** The column is VARCHAR(255), which PostgreSQL counts in characters (code points). */
const MAX_FILE_NAME_CHARS = 255;

export function sanitizeFileName(fileName: string | null): string | null {
  if (!fileName) return null;
  // eslint-disable-next-line no-control-regex
  const base = basename(fileName.replace(/\\/g, '/')).replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!base) return null;
  // Truncate at a grapheme boundary: slicing UTF-16 units could leave half an emoji (a lone
  // surrogate), which the database driver rejects (Phase B).
  let out = '';
  let chars = 0;
  for (const { segment } of fileNameGraphemes.segment(scrubPii(base))) {
    const size = [...segment].length;
    if (chars + size > MAX_FILE_NAME_CHARS) break;
    out += segment;
    chars += size;
  }
  return out || null;
}

function countsFrom(summary: IngestionSummary): Prisma.IngestionBatchUpdateManyMutationInput {
  return {
    format: summary.format,
    byteSize: summary.byteSize,
    totalRows: summary.totalRows,
    acceptedCount: summary.accepted,
    duplicateCount: summary.duplicates,
    rejectedCount: summary.rejected,
    segmentCount: summary.segments,
    redactionCounts: summary.redactionCounts,
  };
}

/**
 * Reads the upload once, in a single pass, while fingerprinting it: SHA-256 of the first 64 KiB
 * (`headSha`) and of everything (`fullSha`, once the end is reached). Bytes read before the
 * ingestion pipeline starts are buffered and replayed to it, so deciding what to do with a reused
 * key never needs a second pass over the file.
 */
class UploadReader {
  private readonly iterator: AsyncIterator<Buffer | string>;
  private readonly full: Hash = createHash('sha256');
  private readonly head: Hash = createHash('sha256');
  private headBytes = 0;
  private buffered: Buffer[] = [];
  bytes = 0;
  done = false;
  /** The upload went past the size limit (counted here, or reported by the multipart parser). */
  tooLarge = false;
  headSha: string | null = null;
  fullSha: string | null = null;

  constructor(
    source: AsyncIterable<Buffer | string>,
    private readonly maxBytes: number,
  ) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private finishHead() {
    if (this.headSha === null) this.headSha = this.head.digest('hex');
  }

  private async next(): Promise<Buffer | null> {
    if (this.done) return null;
    const n = await this.iterator.next();
    if (n.done) {
      this.done = true;
      this.finishHead();
      this.fullSha = this.full.digest('hex');
      return null;
    }
    const buf = typeof n.value === 'string' ? Buffer.from(n.value, 'utf8') : n.value;
    this.bytes += buf.length;
    this.full.update(buf);
    if (this.headSha === null) {
      const take = Math.min(buf.length, HEAD_BYTES - this.headBytes);
      this.head.update(buf.subarray(0, take));
      this.headBytes += take;
      if (this.headBytes >= HEAD_BYTES) this.finishHead();
    }
    return buf;
  }

  /** Like next(), but a size-limit error from the source only marks the upload as too large. */
  private async nextForComparison(): Promise<Buffer | null> {
    if (this.tooLarge) return null;
    try {
      const buf = await this.next();
      if (this.bytes > this.maxBytes) this.tooLarge = true;
      return this.tooLarge ? null : buf;
    } catch (error) {
      if (error instanceof IngestionFileError && error.code === 'payload_too_large') {
        this.tooLarge = true;
        return null;
      }
      throw error;
    }
  }

  /** Bytes received so far and the SHA-256 of exactly those bytes. */
  snapshot(): { bytes: number; sha256: string | null } {
    if (this.fullSha !== null) return { bytes: this.bytes, sha256: this.fullSha };
    return { bytes: this.bytes, sha256: this.bytes > 0 ? this.full.copy().digest('hex') : null };
  }

  /**
   * Reads (and buffers) the first `length` bytes and returns their SHA-256, or null if the upload is
   * shorter, too large, or (with `requireEnd`) longer than `length`. Nothing is consumed, so the
   * buffered bytes still reach the pipeline afterwards. Memory: up to `length` (at most the upload limit).
   */
  async readPrefix(length: number, requireEnd: boolean): Promise<string | null> {
    let buffered = this.buffered.reduce((n, b) => n + b.length, 0);
    while (buffered < length) {
      const buf = await this.nextForComparison();
      if (!buf) return null;
      this.buffered.push(buf);
      buffered += buf.length;
    }
    if (requireEnd) {
      if (buffered > length) return null;
      const more = await this.nextForComparison();
      if (more) {
        this.buffered.push(more);
        return null;
      }
      if (this.tooLarge) return null;
    }
    const hash = createHash('sha256');
    let left = length;
    for (const buf of this.buffered) {
      if (left <= 0) break;
      hash.update(left >= buf.length ? buf : buf.subarray(0, left));
      left -= buf.length;
    }
    return hash.digest('hex');
  }

  /** Reads (and buffers) until the head fingerprint is known. */
  async readHead(): Promise<string> {
    while (this.headSha === null) {
      const buf = await this.nextForComparison();
      if (!buf) break;
      this.buffered.push(buf);
    }
    return this.headSha ?? this.head.copy().digest('hex');
  }

  /** Reads everything that is left, keeping only the hash. Returns TOO_LARGE past the upload limit. */
  async readAll(): Promise<string | typeof TOO_LARGE> {
    this.buffered = [];
    while (await this.nextForComparison());
    return this.tooLarge ? TOO_LARGE : this.fullSha!;
  }

  /** The upload from its first byte, for the pipeline. `onHead` runs once the head fingerprint is known. */
  async *stream(onHead: (sha: string) => Promise<void>): AsyncGenerator<Buffer> {
    let reported = false;
    const report = async () => {
      if (!reported && this.headSha !== null) {
        reported = true;
        await onHead(this.headSha);
      }
    };
    const replay = this.buffered;
    this.buffered = [];
    for (const buf of replay) yield buf;
    await report();
    for (let buf = await this.next(); buf; buf = await this.next()) {
      await report();
      yield buf;
    }
    await report();
  }
}

type BatchRow = Pick<
  IngestionBatch,
  'id' | 'status' | 'fileName' | 'fileSha256' | 'headSha256' | 'receivedBytes' | 'receivedSha256' | 'errorCode' | 'errorMessage' | 'retryOfBatchId'
>;
const BATCH_SELECT = {
  id: true,
  status: true,
  fileName: true,
  fileSha256: true,
  headSha256: true,
  receivedBytes: true,
  receivedSha256: true,
  errorCode: true,
  errorMessage: true,
  retryOfBatchId: true,
} as const;

const isRunning = (status: string) => status === 'received' || status === 'processing';

function keyReused(batchId: string): AppError {
  return new AppError('idempotency_key_reused', 'This Idempotency-Key was already used for a different file.', { batchId });
}

/**
 * Creates a batch, streams the file into it, and moves the batch through its state machine.
 *
 * Idempotency-Key rules (docs/API.md):
 * - Key unused: a new batch is created (201).
 * - Key held by a running batch: wait up to `idempotencyWaitMs` for it to finish, then answer as
 *   below; if it is still running, 409 `idempotency_request_in_progress` (with a retry delay).
 * - Key of a completed batch: same file, 200 replay; different file, 409 `idempotency_key_reused`.
 * - Key of a batch that failed because of the file (415, 413, 422): same file, the original error
 *   again (with `details.replayed`); different file, 409. Never a success.
 * - Key of a batch that failed for another reason (interrupted, revoked access, internal error):
 *   the same upload recovers. The key moves to a new batch linked by `retryOf`, rows the failed
 *   attempt committed count as duplicates, and the response is 201. The new upload must match
 *   every byte the failed attempt received (and, if that attempt had the whole file, end there
 *   too); otherwise 409. This is checked before anything is written.
 */
export async function runIngestionBatch(prisma: PrismaClient, input: RunIngestionInput): Promise<RunIngestionResult> {
  const { organizationId } = input;
  const key = input.idempotencyKey ?? null;
  const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
  const reader = new UploadReader(input.source, input.limits.maxUploadBytes);

  if (!key) return ingest(prisma, input, reader, await createBatch(prisma, input, null, null), null);

  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await prisma.ingestionBatch.findUnique({
      where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: key } },
      select: BATCH_SELECT,
    });
    if (!existing) {
      const created = await createBatch(prisma, input, key, null);
      if (created) return ingest(prisma, input, reader, created, null);
      continue; // Another request took the key first.
    }
    const settled = isRunning(existing.status) ? await waitForBatch(prisma, input, existing, reader, leaseMs) : existing;
    if (isRunning(settled.status)) {
      throw new AppError('idempotency_request_in_progress', 'An upload with this Idempotency-Key is still being processed. Retry shortly.', {
        batchId: settled.id,
        retryAfterSeconds: Math.max(1, Math.ceil(leaseMs / 6000)),
      });
    }
    if (settled.status === 'completed' || settled.status === 'completed_with_errors') {
      const sha = await reader.readAll();
      if (sha === settled.fileSha256) return { batchId: settled.id, replayed: true, retryOf: settled.retryOfBatchId };
      throw keyReused(settled.id);
    }
    if (FILE_FAILURES.has(settled.errorCode ?? '')) {
      // The extension decides some of these outcomes (".txt" is refused, ".jsonl" is not), so it is
      // part of the request's identity here (Phase B).
      if (fileExtension(input.fileName) !== fileExtension(settled.fileName)) throw keyReused(settled.id);
      const head = await reader.readHead();
      const sha = await reader.readAll();
      if (settled.fileSha256) {
        // The whole failed file is known: a byte-identical upload is a replay of the same failure.
        if (sha !== settled.fileSha256) throw keyReused(settled.id);
        throw new AppError(settled.errorCode as ErrorCode, settled.errorMessage ?? 'This upload failed.', {
          batchId: settled.id,
          replayed: true,
          identity: 'full_hash',
        });
      }
      // Only a prefix of the failed file was ever read (it was too large). A prefix cannot prove the
      // two files are the same, so this is never reported as a replay: an upload that is also over
      // the limit gets its own 413, with the identity stated as unknown; anything else is a 409.
      const prefixMatches = settled.headSha256 === null || head === settled.headSha256;
      if (settled.errorCode === 'payload_too_large' && sha === TOO_LARGE && prefixMatches) {
        throw new AppError('payload_too_large', `The file exceeds the ${input.limits.maxUploadBytes}-byte limit.`, {
          batchId: settled.id,
          replayed: false,
          identity: 'unknown',
        });
      }
      throw keyReused(settled.id);
    }
    // Interrupted, revoked or internal failure: the same upload may finish the job, but only if it is
    // byte-identical to everything the failed attempt received. A shared prefix (for example the
    // first 64 KiB) is not enough.
    if (settled.receivedBytes > 0 && settled.receivedSha256) {
      const prefix = await reader.readPrefix(settled.receivedBytes, settled.fileSha256 !== null);
      if (prefix !== settled.receivedSha256) throw keyReused(settled.id);
    } else {
      // The failed attempt committed nothing, so no rows of two files can be mixed; the early
      // fingerprint is still compared when it exists.
      const head = await reader.readHead();
      if (settled.headSha256 !== null && head !== settled.headSha256) throw keyReused(settled.id);
    }
    const created = await takeOverKey(prisma, input, key, settled.id);
    if (created) return ingest(prisma, input, reader, created, settled.id);
  }
  throw new AppError('idempotency_request_in_progress', 'Another request is using this Idempotency-Key. Retry shortly.', {
    retryAfterSeconds: 1,
  });
}

/** Reads the head fingerprint while waiting for a running batch to finish (or to be found dead). */
async function waitForBatch(prisma: PrismaClient, input: RunIngestionInput, batch: BatchRow, reader: UploadReader, leaseMs: number): Promise<BatchRow> {
  await reader.readHead();
  const deadline = Date.now() + (input.idempotencyWaitMs ?? DEFAULT_IDEMPOTENCY_WAIT_MS);
  let current = batch;
  for (;;) {
    await reconcileStaleBatches(prisma, { leaseMs, only: { id: current.id, organizationId: input.organizationId } });
    const fresh = await prisma.ingestionBatch.findUnique({ where: { id: current.id }, select: BATCH_SELECT });
    if (!fresh) return current;
    current = fresh;
    if (!isRunning(current.status) || Date.now() >= deadline) return current;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

async function createBatch(prisma: PrismaClient, input: RunIngestionInput, key: string | null, retryOf: string | null): Promise<string>;
async function createBatch(prisma: PrismaClient, input: RunIngestionInput, key: string, retryOf: string | null): Promise<string | null>;
async function createBatch(prisma: PrismaClient, input: RunIngestionInput, key: string | null, retryOf: string | null): Promise<string | null> {
  try {
    const batch = await prisma.ingestionBatch.create({ data: batchData(input, key, retryOf), select: { id: true } });
    return batch.id;
  } catch (error) {
    if (key && isUniqueViolation(error)) return null;
    throw error;
  }
}

function batchData(input: RunIngestionInput, key: string | null, retryOf: string | null): Prisma.IngestionBatchUncheckedCreateInput {
  return {
    organizationId: input.organizationId,
    createdByUserId: input.userId,
    fileName: sanitizeFileName(input.fileName),
    idempotencyKey: key,
    retryOfBatchId: retryOf,
    schemaVersion: SCHEMA_VERSION,
    parserVersion: PARSER_VERSION,
    redactionVersion: REDACTION_VERSION,
  };
}

/**
 * Atomically moves the key from a failed batch to a new batch (compare-and-set on the old row), so
 * two concurrent retries cannot both take it. The old batch keeps the key in
 * `superseded_idempotency_key` for the audit trail. Returns null if another request won.
 */
async function takeOverKey(prisma: PrismaClient, input: RunIngestionInput, key: string, failedId: string): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    const released = await tx.ingestionBatch.updateMany({
      where: { id: failedId, organizationId: input.organizationId, idempotencyKey: key, status: 'failed' },
      data: { idempotencyKey: null, supersededIdempotencyKey: key },
    });
    if (released.count !== 1) return null;
    const batch = await tx.ingestionBatch.create({ data: batchData(input, key, failedId), select: { id: true } });
    return batch.id;
  });
}

interface Failure {
  code: string;
  message: string;
  /** What the client receives; null re-throws the original error (a 500). */
  response: AppError | null;
}

function classify(error: unknown, batchId: string): Failure {
  if (error instanceof IngestionFileError) {
    return { code: error.code, message: error.message, response: new AppError(error.code, error.message, { batchId }) };
  }
  if (error instanceof AuthorizationRevokedError) {
    const message =
      'Your access was removed while the upload was running. Rows committed before that are kept; the rest of the file was not processed.';
    return { code: 'authorization_revoked', message, response: new AppError('authorization_revoked', message, { batchId, partial: true }) };
  }
  if (error instanceof BatchNotActiveError || error instanceof UploadInterruptedError) {
    return { code: INTERRUPTED_CODE, message: INTERRUPTED_MESSAGE, response: new AppError('ingestion_interrupted', INTERRUPTED_MESSAGE, { batchId, partial: true }) };
  }
  return { code: 'internal_error', message: 'Ingestion stopped because of an internal error. Retry with the same Idempotency-Key.', response: null };
}

/** When the first attempt at this upload started: a retry of an interrupted upload is still the same upload. */
async function firstReceived(prisma: PrismaClient, batchId: string): Promise<Date> {
  let first = new Date();
  for (let id: string | null = batchId, depth = 0; id && depth < 100; depth++) {
    const b: { createdAt: Date; retryOfBatchId: string | null } | null = await prisma.ingestionBatch.findUnique({ where: { id }, select: { createdAt: true, retryOfBatchId: true } });
    if (!b) break;
    first = b.createdAt;
    id = b.retryOfBatchId;
  }
  return first;
}

async function ingest(
  prisma: PrismaClient,
  input: RunIngestionInput,
  reader: UploadReader,
  batchId: string,
  retryOf: string | null,
): Promise<RunIngestionResult> {
  const { organizationId } = input;
  const target = { id: batchId, organizationId };
  const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;

  const receivedAt = input.receivedAt ?? (await firstReceived(prisma, batchId));
  await transitionBatch(prisma, target, 'processing', { startedAt: new Date() });
  await touchBatch(prisma, target);
  const heartbeat = setInterval(() => {
    touchBatch(prisma, target).catch(() => undefined);
  }, Math.max(500, Math.floor(leaseMs / 3)));
  heartbeat.unref();

  try {
    const summary = await ingestStream({
      source: reader.stream(async (headSha) => {
        await prisma.ingestionBatch.updateMany({ where: target, data: { headSha256: headSha } });
      }),
      fileName: input.fileName,
      limits: input.limits,
      sink: createPrismaIngestionSink(prisma, {
        organizationId,
        batchId,
        guard: input.guard,
        receivedAt,
        onRetry: input.onRetry,
        received: () => reader.snapshot(),
      }),
      chunkSize: input.chunkSize,
    });
    const finished = await transitionBatch(prisma, target, summary.rejected > 0 ? 'completed_with_errors' : 'completed', {
      ...countsFrom(summary),
      fileSha256: reader.fullSha ?? summary.fileSha256,
      headSha256: reader.headSha,
      receivedBytes: reader.bytes,
      receivedSha256: reader.fullSha ?? summary.fileSha256,
      completedAt: new Date(),
    });
    if (!finished) throw new BatchNotActiveError();
    return { batchId, replayed: false, retryOf };
  } catch (error) {
    const failure = classify(error, batchId);
    const progress = progressOf(error);
    // For a file error, read the rest so the stored hash identifies the file; a later upload of
    // the same file then gets the same error instead of a fresh attempt. Oversized files are not read.
    if (error instanceof IngestionFileError && error.code !== 'payload_too_large' && !reader.done) {
      await reader.readAll().catch(() => undefined);
    }
    // Counters are not touched here: the sink wrote them with each committed chunk. If this write
    // fails too (database down), the lease expires and the reconciler fails the batch instead.
    const received = reader.snapshot();
    await transitionBatch(prisma, target, 'failed', {
      format: progress?.format ?? null,
      byteSize: reader.bytes,
      fileSha256: reader.fullSha,
      headSha256: reader.headSha,
      receivedBytes: received.bytes,
      receivedSha256: received.sha256,
      errorCode: failure.code,
      errorMessage: failure.message,
      completedAt: new Date(),
    }).catch(() => false);
    if (failure.response) throw failure.response;
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}
