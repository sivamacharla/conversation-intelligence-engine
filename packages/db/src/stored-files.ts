import { dirname } from 'node:path';
import { LocalStore, ownsKey, type ObjectStore } from '@cie/storage';
import type { PrismaClient } from '@prisma/client';

/** A storage failure does not use up a job's attempts until the job is this old. */
export const STORAGE_PATIENCE_MS = 3_600_000;
export const STORAGE_RETRY_MS = 30_000;

/**
 * The store a job's file is in. The API and the workers are given the configured one. Without it (a
 * script, a test) the file is looked up by the full path that was saved with the job.
 */
export const storeFor = (store: ObjectStore | undefined, storagePath: string): ObjectStore => store ?? new LocalStore(dirname(storagePath));

/** A job's key names another organization. That cannot happen by itself, so nothing is read or removed. */
export class ForeignUploadError extends Error {
  constructor() {
    super('The stored upload does not belong to this organization.');
    this.name = 'ForeignUploadError';
  }
}
export function assertOwnUpload(organizationId: string, storagePath: string): void {
  if (!ownsKey(organizationId, storagePath)) throw new ForeignUploadError();
}

/**
 * Removes a stored upload that is no longer needed. False when it could not be removed (a file that
 * is still open on Windows, storage that is away): the work it belonged to is finished all the same,
 * and sweepStoredFiles tries again.
 */
export async function discardUpload(store: ObjectStore | undefined, organizationId: string, storagePath: string): Promise<boolean> {
  if (!ownsKey(organizationId, storagePath)) return false;
  return storeFor(store, storagePath).delete(storagePath).then(() => true, () => false);
}

/**
 * Removes stored uploads that nothing refers to any more (P407). A job's upload, or a deleted
 * organization's uploads, are removed right after the commit; a process that dies in between leaves
 * raw customer data behind that no row points to. This looks from the other side: any upload in the
 * store that no waiting or running job needs, and that is older than `olderThanMs` (an upload that
 * has just arrived may not have its job yet).
 *
 * The folder, or the bucket and prefix, must belong to this database alone, so the worker sweeps only
 * storage that is configured explicitly.
 */
export async function sweepStoredFiles(prisma: PrismaClient, store: ObjectStore, options: { olderThanMs?: number; limit?: number } = {}): Promise<number> {
  const cutoff = Date.now() - (options.olderThanMs ?? 3_600_000);
  const old: string[] = [];
  for await (const o of store.list()) {
    if (o.modifiedAt.getTime() <= cutoff) old.push(o.key);
    if (old.length >= (options.limit ?? 1_000)) break;
  }
  if (!old.length) return 0;
  // Read after the listing: a job created since then has an upload that is too new to be on the list.
  // Compared by name, because uploads from before keys had an owner were saved with their full path.
  const nameOf = (path: string) => path.split(/[\\/]/).at(-1)!;
  const live = { where: { status: { in: ['queued', 'running'] } }, select: { storagePath: true } };
  const [ingestion, audio] = await Promise.all([prisma.ingestionJob.findMany(live), prisma.audioJob.findMany(live)]);
  const needed = new Set([...ingestion, ...audio].map((j) => nameOf(j.storagePath)));
  let removed = 0;
  for (const key of old) if (!needed.has(nameOf(key)) && (await store.delete(key).then(() => true, () => false))) removed++;
  return removed;
}
