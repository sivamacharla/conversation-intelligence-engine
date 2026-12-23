import { createReadStream, createWriteStream } from 'node:fs';
import { access, constants, mkdir, open, opendir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { LEGACY_NAME, UPLOAD_KEY } from './keys';
import { guarded, meter } from './stream';
import { ObjectMissingError, ObjectTooLargeError, StorageUnavailableError, type ObjectStore, type PutOptions, type PutResult, type StoredObject } from './types';

const reasonOf = (error: unknown) => (error as { code?: string } | null)?.code ?? 'unknown';
const isFileError = (error: unknown) => typeof (error as { syscall?: unknown } | null)?.syscall === 'string' && !/^(read|connect|accept|getaddrinfo)$/.test((error as { syscall: string }).syscall);

/** Files in one private folder: `0600` in `0700` folders. API and workers must see the same folder. */
export class LocalStore implements ObjectStore {
  readonly kind = 'local' as const;
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  /**
   * The file of a key. Keys come from the database, so a key that leaves the folder is a broken row,
   * not a missing file. An upload from before keys had an owner was saved with its full path, as the
   * API saw it. Workers can have the folder mounted elsewhere, so only the name counts, in this folder.
   */
  private path(key: string): string {
    const path = join(this.root, ...(/^(?:[A-Za-z]:)?[\\/]/.test(key) ? [key.split(/[\\/]/).at(-1)!] : key.split('/')));
    const inside = relative(this.root, path);
    const name = inside.split(sep).join('/').replace(/\.partial$/, '');
    if (!UPLOAD_KEY.test(name) && !LEGACY_NAME.test(name)) throw new StorageUnavailableError('invalid_key');
    return path;
  }

  async put(key: string, source: Readable, options: PutOptions): Promise<PutResult> {
    const path = this.path(key);
    // Written under another name first: a reader, or the sweep after a crash, never sees half a file as an upload.
    const partial = `${path}.partial`;
    const m = meter(options.maxBytes);
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await pipeline(source, m.stream, createWriteStream(partial, { flags: 'wx', mode: 0o600, flush: true }), { signal: options.signal });
      await rename(partial, path);
      return m.result();
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined);
      if (error instanceof ObjectTooLargeError || options.signal?.aborted || !isFileError(error)) throw error;
      throw new StorageUnavailableError(reasonOf(error));
    }
  }

  async open(key: string): Promise<Readable> {
    const path = this.path(key);
    try {
      const file = await open(path, 'r');
      return guarded(createReadStream('', { fd: file, autoClose: true }), reasonOf);
    } catch (error) {
      // "No such file" means the upload is gone only if the upload folder is there. If that is missing
      // too, a volume is not mounted, and the file is probably fine.
      if (reasonOf(error) === 'ENOENT' && (await stat(this.root).then((s) => s.isDirectory(), () => false))) throw new ObjectMissingError();
      throw new StorageUnavailableError(reasonOf(error));
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true }).catch((error: unknown) => {
      throw new StorageUnavailableError(reasonOf(error));
    });
  }

  async *list(): AsyncGenerator<StoredObject> {
    const files = async function* (dir: string): AsyncGenerator<string> {
      for await (const entry of await opendir(dir)) {
        if (entry.isDirectory()) yield* files(join(dir, entry.name));
        else if (entry.isFile()) yield join(dir, entry.name);
      }
    };
    try {
      for await (const path of files(this.root)) {
        const name = relative(this.root, path).split(sep).join('/');
        // What a crash left half written ends in ".partial", and is listed and deleted under that name.
        const key = name.replace(/\.partial$/, '');
        if (!UPLOAD_KEY.test(key) && !LEGACY_NAME.test(key)) continue;
        const info = await stat(path).catch(() => null);
        if (info) yield { key: name, bytes: info.size, modifiedAt: info.mtime };
      }
    } catch (error) {
      throw new StorageUnavailableError(reasonOf(error));
    }
  }

  async check(): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await access(this.root, constants.R_OK | constants.W_OK);
    } catch (error) {
      throw new StorageUnavailableError(reasonOf(error));
    }
  }
}
