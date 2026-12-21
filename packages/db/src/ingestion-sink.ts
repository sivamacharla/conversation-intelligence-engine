import { randomUUID } from 'node:crypto';
import { SCHEMA_VERSION } from '@cie/contracts';
import {
  REDACTION_VERSION,
  type IngestionSink,
  type NormalizedConversation,
  type PersistChunkResult,
  type RowRejection,
} from '@cie/ingestion';
import type { Prisma, PrismaClient } from '@prisma/client';

const SEGMENT_INSERT_BATCH = 2_000;
const PREVIEW_CODE_POINTS = 200;

export function previewOf(text: string): string {
  return Array.from(text.replace(/\s+/g, ' ')).slice(0, PREVIEW_CODE_POINTS).join('');
}

/**
 * Writes one chunk per transaction. Conversations are inserted with ON CONFLICT DO NOTHING on
 * (organization_id, external_id), so concurrent uploads of the same data cannot duplicate rows.
 * Rows that were not inserted are classified as exact duplicates or as conflicts.
 */
export function createPrismaIngestionSink(
  prisma: PrismaClient,
  context: { organizationId: string; batchId: string },
): IngestionSink {
  const { organizationId, batchId } = context;
  return {
    async persistChunk(records: NormalizedConversation[]): Promise<PersistChunkResult> {
      return prisma.$transaction(
        async (tx) => {
          const inserted = await tx.conversation.createManyAndReturn({
            data: records.map((r) => ({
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

          const segments: Prisma.TranscriptSegmentCreateManyInput[] = [];
          for (const record of records) {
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
              });
            }
          }
          for (let i = 0; i < segments.length; i += SEGMENT_INSERT_BATCH) {
            await tx.transcriptSegment.createMany({ data: segments.slice(i, i + SEGMENT_INSERT_BATCH) });
          }

          let duplicates = 0;
          const conflicts: RowRejection[] = [];
          const notInserted = records.filter((r) => !insertedIds.has(r.externalId));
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
          return { insertedExternalIds: [...insertedIds.keys()], duplicates, conflicts };
        },
        { maxWait: 10_000, timeout: 120_000 },
      );
    },

    async recordRejections(rejections: RowRejection[]): Promise<void> {
      if (!rejections.length) return;
      await prisma.ingestionRejection.createMany({
        data: rejections.map((r) => ({
          organizationId,
          batchId,
          rowNumber: r.rowNumber,
          externalId: r.externalId,
          code: r.code,
          field: r.field,
          message: r.message.slice(0, 300),
        })),
      });
    },
  };
}
