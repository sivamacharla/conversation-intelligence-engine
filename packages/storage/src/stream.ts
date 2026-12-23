import { createHash } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { ObjectTooLargeError, StorageIntegrityError, StorageUnavailableError, type ObjectStore, type PutResult } from './types';

const HEAD_BYTES = 4_096;

/** Counts, hashes and limits what passes through, and keeps the first bytes. */
export function meter(maxBytes: number): { stream: Transform; result: () => PutResult } {
  const hash = createHash('sha256');
  const head: Buffer[] = [];
  let headBytes = 0;
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) return callback(new ObjectTooLargeError(maxBytes));
      hash.update(chunk);
      if (headBytes < HEAD_BYTES) {
        const part = chunk.subarray(0, HEAD_BYTES - headBytes);
        head.push(Buffer.from(part));
        headBytes += part.length;
      }
      callback(null, chunk);
    },
  });
  return { stream, result: () => ({ bytes, sha256: hash.digest('hex'), head: Buffer.concat(head) }) };
}

/**
 * Reads an object to its end and compares it with the checksum taken while it was uploaded. An
 * upload is processed only after this: rows of a damaged file would be stored before its end, where
 * the damage shows, is reached.
 */
export async function verify(store: ObjectStore, key: string, sha256: string): Promise<void> {
  const hash = createHash('sha256');
  for await (const chunk of await store.open(key)) hash.update(chunk as Buffer);
  if (hash.digest('hex') !== sha256) throw new StorageIntegrityError();
}

/** A whole object in memory, checked. For recordings, which are parsed as a whole. */
export async function readVerified(store: ObjectStore, key: string, sha256: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of await store.open(key)) chunks.push(chunk as Buffer);
  const data = Buffer.concat(chunks);
  if (createHash('sha256').update(data).digest('hex') !== sha256) throw new StorageIntegrityError();
  return data;
}

/** Turns whatever a source stream fails with into a storage error, for a reader that knows only those. */
export function guarded(source: Readable, reasonOf: (error: unknown) => string): Readable {
  const out = new Transform({ transform: (chunk, _e, cb) => cb(null, chunk) });
  source.on('error', (error) => out.destroy(new StorageUnavailableError(reasonOf(error))));
  // A connection that ends early closes without an error in some versions.
  source.on('close', () => {
    if (!source.readableEnded && !out.destroyed) out.destroy(new StorageUnavailableError('closed'));
  });
  out.on('close', () => source.destroy());
  return source.pipe(out);
}
