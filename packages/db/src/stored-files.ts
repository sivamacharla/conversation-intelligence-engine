import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { discardFile } from './deletion';

/** The stored upload is gone: retrying cannot help. */
export class UploadMissingError extends Error {
  constructor() {
    super('The stored upload no longer exists.');
    this.name = 'UploadMissingError';
  }
}

/** The storage cannot be reached or read right now. The upload may be fine, so it is kept and tried again (P410). */
export class StorageUnavailableError extends Error {
  constructor() {
    super('The upload storage is not available.');
    this.name = 'StorageUnavailableError';
  }
}

/** A storage failure does not use up a job's attempts until the job is this old. */
export const STORAGE_PATIENCE_MS = 3_600_000;
export const STORAGE_RETRY_MS = 30_000;

/**
 * Opens a stored upload. Only "no such file" in a folder that is there means the upload is gone. A
 * missing folder is a volume that is not mounted, and any other error is the storage's.
 */
export async function openStored(path: string): Promise<FileHandle> {
  try {
    return await open(path, 'r');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT' && (await stat(dirname(path)).then((s) => s.isDirectory(), () => false))) throw new UploadMissingError();
    throw new StorageUnavailableError();
  }
}

export async function readStored(path: string): Promise<Buffer> {
  const file = await openStored(path);
  try {
    return await file.readFile();
  } catch {
    throw new StorageUnavailableError();
  } finally {
    await file.close().catch(() => undefined);
  }
}

const STORED_NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.upload$/;

/**
 * Removes stored uploads that nothing refers to any more (P407). A job's file, or a deleted
 * organization's files, are removed right after the commit; a process that dies in between leaves
 * raw customer data behind that no row points to. This looks from the other side: any upload in the
 * folder that no waiting or running job needs, and that was not written to for `olderThanMs` (an
 * upload still arriving has no job yet). Only files with a name this project gives are touched.
 *
 * The folder must belong to this database alone, so the worker sweeps only a folder that is
 * configured explicitly (INGEST_STORAGE_DIR).
 */
export async function sweepStoredFiles(prisma: PrismaClient, dir: string, options: { olderThanMs?: number; limit?: number } = {}): Promise<number> {
  const cutoff = Date.now() - (options.olderThanMs ?? 3_600_000);
  const names = (await readdir(dir).catch(() => [])).filter((n) => STORED_NAME.test(n));
  if (!names.length) return 0;
  // Read after the listing: a job created since then has a file that is too new to be removed.
  const live = { where: { status: { in: ['queued', 'running'] } }, select: { storagePath: true } };
  const [ingestion, audio] = await Promise.all([prisma.ingestionJob.findMany(live), prisma.audioJob.findMany(live)]);
  // Compared by name: the API and the worker may see the folder under different paths.
  const needed = new Set([...ingestion, ...audio].map((j) => basename(j.storagePath.replace(/\\/g, '/'))));
  let removed = 0;
  for (const name of names) {
    if (removed >= (options.limit ?? 1_000)) break;
    if (needed.has(name)) continue;
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.mtimeMs > cutoff) continue;
    if (await discardFile(path)) removed++;
  }
  return removed;
}
