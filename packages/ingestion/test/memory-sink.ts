import type { IngestionSink, NormalizedConversation, PersistChunkResult, RowRejection } from '../src/types';

/** Test double with the same dedupe semantics as the database sink. */
export class MemorySink implements IngestionSink {
  readonly stored = new Map<string, NormalizedConversation>();
  readonly rejections: RowRejection[] = [];
  readonly chunkSizes: number[] = [];

  persistChunk(records: NormalizedConversation[]): Promise<PersistChunkResult> {
    this.chunkSizes.push(records.length);
    const insertedExternalIds: string[] = [];
    const conflicts: RowRejection[] = [];
    let duplicates = 0;
    for (const record of records) {
      const existing = this.stored.get(record.externalId);
      if (!existing) {
        this.stored.set(record.externalId, record);
        insertedExternalIds.push(record.externalId);
      } else if (existing.contentHash === record.contentHash) {
        duplicates++;
      } else {
        conflicts.push({
          rowNumber: record.rowNumber,
          externalId: record.externalId,
          code: 'external_id_conflict',
          field: 'external_id',
          message: 'a different conversation with this external_id already exists',
        });
      }
    }
    return Promise.resolve({ insertedExternalIds, duplicates, conflicts });
  }

  recordRejections(rejections: RowRejection[]): Promise<void> {
    this.rejections.push(...rejections);
    return Promise.resolve();
  }
}
