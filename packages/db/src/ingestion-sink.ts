import { randomUUID } from 'node:crypto';
import { hasPermission, SCHEMA_VERSION, type Permission } from '@cie/contracts';
import {
  REDACTION_VERSION,
  type CommittedCounts,
  type IngestionSink,
  type NormalizedConversation,
  type PersistChunkResult,
  type RowRejection,
} from '@cie/ingestion';
import { sqlStateOf } from '@cie/observability';
import { Prisma, type PrismaClient } from '@prisma/client';
import { deletedSince } from './deletion';

const SEGMENT_INSERT_BATCH = 2_000;
const PREVIEW_CODE_POINTS = 200;
const RETRYABLE_SQLSTATES = new Set(['40P01', '40001']);
const DEFAULT_MAX_ATTEMPTS = 5;

export function previewOf(text: string): string {
  return Array.from(text.replace(/\s+/g, ' ')).slice(0, PREVIEW_CODE_POINTS).join('');
}

/** The uploader lost the membership or permission (or signed out) while the upload was running. */
export class AuthorizationRevokedError extends Error {
  constructor() {
    super('The uploader is no longer allowed to write to this organization.');
    this.name = 'AuthorizationRevokedError';
  }
}

/** The batch is no longer `processing` (its lease expired and another process failed it). */
export class BatchNotActiveError extends Error {
  constructor() {
    super('The batch is no longer being processed by this request.');
    this.name = 'BatchNotActiveError';
  }
}

/** Checked inside every write transaction, so a revoked uploader stops at a transaction boundary. */
export interface UploaderGuard {
  userId: string;
  sessionId?: string;
  permission: Permission;
}

export interface RetryInfo {
  attempt: number;
  code?: string;
  sqlState?: string;
}

/** How much of the upload the server has received, and the SHA-256 of exactly those bytes. */
export interface ReceivedFingerprint {
  bytes: number;
  sha256: string | null;
}

export interface SinkOptions {
  organizationId: string;
  batchId: string;
  guard?: UploaderGuard;
  /** When this upload was first received. A conversation deleted since then is not stored again (P408). */
  receivedAt: Date;
  /** Read at each commit and stored with the counters, so a recovery can be checked against it. */
  received?: () => ReceivedFingerprint;
  maxAttempts?: number;
  onRetry?: (info: RetryInfo) => void;
}

/** Deadlocks and serialization failures roll the whole transaction back, so retrying it is safe. */
export function isRetryableTransactionError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') return true;
  if (!(error instanceof Error)) return false;
  const state = sqlStateOf(error.message);
  return (state !== undefined && RETRYABLE_SQLSTATES.has(state)) || /deadlock detected/i.test(error.message);
}

async function withRetry<T>(run: () => Promise<T>, options: SinkOptions): Promise<T> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryableTransactionError(error)) throw error;
      const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
      options.onRetry?.({ attempt, code, sqlState: error instanceof Error ? sqlStateOf(error.message) : undefined });
      // Exponential backoff with jitter: about 25, 50, 100, 200 ms.
      await new Promise((r) => setTimeout(r, 25 * 2 ** (attempt - 1) + Math.random() * 25));
    }
  }
}

async function assertUploaderAllowed(tx: Prisma.TransactionClient, organizationId: string, guard: UploaderGuard): Promise<void> {
  const membership = await tx.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId: guard.userId } },
    select: { role: true },
  });
  if (!membership || !hasPermission(membership.role, guard.permission)) throw new AuthorizationRevokedError();
  if (guard.sessionId) {
    const session = await tx.session.findUnique({ where: { id: guard.sessionId }, select: { revokedAt: true } });
    if (!session || session.revokedAt) throw new AuthorizationRevokedError();
  }
}

/** Writes the batch counters and renews the lease, but only while this batch is still processing. */
async function writeCounters(
  tx: Prisma.TransactionClient,
  organizationId: string,
  batchId: string,
  c: CommittedCounts,
  received: ReceivedFingerprint | undefined,
): Promise<void> {
  const fingerprint = received?.sha256
    ? Prisma.sql`, "received_bytes" = ${received.bytes}, "received_sha256" = ${received.sha256}`
    : Prisma.empty;
  const updated = await tx.$executeRaw`
    UPDATE "ingestion_batches"
    SET "total_rows" = ${c.totalRows}, "accepted_count" = ${c.accepted}, "duplicate_count" = ${c.duplicates},
        "rejected_count" = ${c.rejected}, "segment_count" = ${c.segments},
        "redaction_counts" = ${JSON.stringify(c.redactionCounts)}::jsonb,
        "heartbeat_at" = now(), "updated_at" = now() ${fingerprint}
    WHERE "id" = ${batchId}::uuid AND "organization_id" = ${organizationId}::uuid AND "status" = 'processing'`;
  if (updated !== 1) throw new BatchNotActiveError();
}

const byExternalId = (a: NormalizedConversation, b: NormalizedConversation) =>
  a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0;

/**
 * Writes one chunk per transaction:
 *
 * - The uploader's access is re-checked first (when a guard is given).
 * - Conversations are inserted in external_id order with ON CONFLICT DO NOTHING on
 *   (organization_id, external_id). The fixed order means concurrent uploads of overlapping rows
 *   take row locks in the same order, so they wait for each other instead of deadlocking.
 * - Rows that were not inserted are classified as exact duplicates or as conflicts, and conflicts
 *   are stored as rejections in the same transaction.
 * - The batch counters (and lease) are written last, in the same transaction, so they always match
 *   the committed rows. If the batch is no longer processing, the whole chunk rolls back.
 *
 * Deadlocks and serialization failures retry the whole transaction (bounded, with backoff).
 */
export function createPrismaIngestionSink(prisma: PrismaClient, options: SinkOptions): IngestionSink {
  const { organizationId, batchId, guard } = options;
  const rejectionRows = (rejections: RowRejection[]) =>
    rejections.map((r) => ({
      organizationId,
      batchId,
      rowNumber: r.rowNumber,
      externalId: r.externalId,
      code: r.code,
      field: r.field,
      message: r.message.slice(0, 300),
    }));

  return {
    persistChunk(records, project): Promise<PersistChunkResult> {
      const ordered = [...records].sort(byExternalId);
      return withRetry(
        () =>
          prisma.$transaction(
            async (tx) => {
              if (guard) await assertUploaderAllowed(tx, organizationId, guard);
              const inserted = await tx.conversation.createManyAndReturn({
                data: ordered.map((r) => ({
                  id: randomUUID(),
                  organizationId,
                  batchId,
                  externalId: r.externalId,
                  startedAt: r.startedAt,
                  sourceTimezone: r.sourceTimezone,
                  product: r.product,
                  region: r.region,
                  team: r.team,
                  channel: r.channel,
                  transcriptText: r.transcriptText,
                  preview: previewOf(r.transcriptText),
                  segmentCount: r.segments.length,
                  charCount: r.transcriptText.length,
                  contentHash: r.contentHash,
                  redactionCounts: r.redactionCounts,
                  redactionVersion: REDACTION_VERSION,
                  schemaVersion: SCHEMA_VERSION,
                })),
                skipDuplicates: true,
                select: { id: true, externalId: true },
              });
              const insertedIds = new Map(inserted.map((row) => [row.externalId, row.id]));
              // Looked up after the insert: it waits for a deletion of the same conversation that is
              // still running, and then the deletion's marker is visible here.
              const deleted = await deletedSince(tx, organizationId, [...insertedIds.keys()], options.receivedAt);
              if (deleted.size) {
                await tx.conversation.deleteMany({ where: { organizationId, id: { in: [...deleted].map((e) => insertedIds.get(e)!) } } });
                for (const e of deleted) insertedIds.delete(e);
              }

              const segments: Prisma.TranscriptSegmentCreateManyInput[] = [];
              for (const record of ordered) {
                const conversationId = insertedIds.get(record.externalId);
                if (!conversationId) continue;
                for (const s of record.segments) {
                  segments.push({
                    id: randomUUID(),
                    organizationId,
                    conversationId,
                    segmentIndex: s.index,
                    speaker: s.speaker,
                    speakerLabel: s.speakerLabel,
                    text: s.text,
                    charStart: s.charStart,
                    charEnd: s.charEnd,
                    startMs: s.startMs,
                    endMs: s.endMs,
                    redactions: s.redactions.map((m) => ({ type: m.type, start: m.start, end: m.end })),
                  });
                }
              }
              for (let i = 0; i < segments.length; i += SEGMENT_INSERT_BATCH) {
                await tx.transcriptSegment.createMany({ data: segments.slice(i, i + SEGMENT_INSERT_BATCH) });
              }

              let duplicates = 0;
              const conflicts: RowRejection[] = [];
              // Without the external id: it belongs to something that was deleted. The row number finds it.
              for (const r of ordered) if (deleted.has(r.externalId)) conflicts.push({ rowNumber: r.rowNumber, externalId: null, code: 'conversation_deleted', field: null, message: 'this conversation was deleted while the upload was being processed' });
              const notInserted = ordered.filter((r) => !insertedIds.has(r.externalId) && !deleted.has(r.externalId));
              if (notInserted.length) {
                const existing = await tx.conversation.findMany({
                  where: { organizationId, externalId: { in: notInserted.map((r) => r.externalId) } },
                  select: { externalId: true, contentHash: true },
                });
                const hashes = new Map(existing.map((e) => [e.externalId, e.contentHash]));
                for (const record of notInserted) {
                  if (hashes.get(record.externalId) === record.contentHash) {
                    duplicates++;
                  } else {
                    conflicts.push({
                      rowNumber: record.rowNumber,
                      externalId: record.externalId,
                      code: 'external_id_conflict',
                      field: 'external_id',
                      message: 'a different conversation with this external_id was already ingested',
                    });
                  }
                }
              }
              conflicts.sort((a, b) => a.rowNumber - b.rowNumber);
              if (conflicts.length) await tx.ingestionRejection.createMany({ data: rejectionRows(conflicts) });

              const result: PersistChunkResult = {
                insertedExternalIds: [...insertedIds.keys()],
                duplicates,
                conflicts,
                conflictsPersisted: true,
              };
              if (project) await writeCounters(tx, organizationId, batchId, project(result), options.received?.());
              return result;
            },
            { maxWait: 10_000, timeout: 120_000 },
          ),
        options,
      );
    },

    async recordRejections(rejections, committed): Promise<void> {
      if (!rejections.length) return;
      await withRetry(
        () =>
          prisma.$transaction(async (tx) => {
            if (guard) await assertUploaderAllowed(tx, organizationId, guard);
            await tx.ingestionRejection.createMany({ data: rejectionRows(rejections) });
            if (committed) await writeCounters(tx, organizationId, batchId, committed, options.received?.());
          }),
        options,
      );
    },
  };
}
