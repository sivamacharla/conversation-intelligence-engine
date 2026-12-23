import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Prisma } from '@prisma/client';

/**
 * Deleting a conversation and writing something that quotes it can happen at the same time. Every
 * writer that stores a quote or a reference first takes a shared lock on the conversations, in the
 * same transaction as the write, and leaves out those that are gone; a deletion takes the exclusive
 * lock before it looks for copies. So either the deletion sees the new copy and removes it, or the
 * writer sees that the conversation is gone. Returns the ids that still exist.
 */
export async function lockConversations(tx: Prisma.TransactionClient, organizationId: string, ids: Iterable<string>): Promise<Set<string>> {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return new Set();
  // One order for everybody, so two writers cannot wait for each other.
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM conversations WHERE organization_id = ${organizationId}::uuid AND id = ANY(${wanted}::uuid[]) ORDER BY id FOR KEY SHARE`;
  return new Set(rows.map((r) => r.id));
}

const hashOf = (organizationId: string, externalId: string) => createHash('sha256').update(`${organizationId}\0${externalId}`).digest('hex');

export async function markDeleted(tx: Prisma.TransactionClient, organizationId: string, externalIds: readonly string[]): Promise<void> {
  const hashes = [...new Set(externalIds.map((e) => hashOf(organizationId, e)))].sort();
  await tx.$executeRaw`
    INSERT INTO deletion_markers (organization_id, external_id_hash, deleted_at) SELECT ${organizationId}::uuid, h, clock_timestamp() FROM unnest(${hashes}::text[]) h
    ON CONFLICT (organization_id, external_id_hash) DO UPDATE SET deleted_at = EXCLUDED.deleted_at`;
}

/** Which of these external ids were deleted at or after `since`, the time the current work was received. */
export async function deletedSince(tx: Prisma.TransactionClient, organizationId: string, externalIds: readonly string[], since: Date): Promise<Set<string>> {
  if (!externalIds.length) return new Set();
  const byHash = new Map(externalIds.map((e) => [hashOf(organizationId, e), e]));
  const rows = await tx.$queryRaw<Array<{ h: string }>>`SELECT external_id_hash AS h FROM deletion_markers WHERE organization_id = ${organizationId}::uuid AND external_id_hash = ANY(${[...byHash.keys()]}::text[]) AND deleted_at >= ${since}`;
  return new Set(rows.map((r) => byHash.get(r.h)!));
}

/**
 * Removes a stored upload that is no longer needed. False when it could not be removed (a file that
 * is still open on Windows, storage that is away): the work it belonged to is finished all the same,
 * and sweepStoredFiles tries again.
 */
export async function discardFile(path: string): Promise<boolean> {
  return rm(path, { force: true }).then(() => true, () => false);
}
