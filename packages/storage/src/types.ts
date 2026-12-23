import type { Readable } from 'node:stream';

/** The object does not exist. Retrying cannot help. */
export class ObjectMissingError extends Error {
  constructor() {
    super('The stored upload no longer exists.');
    this.name = 'ObjectMissingError';
  }
}

/**
 * The storage cannot be reached, or refuses this service, right now. The object may be fine, so it is
 * kept and tried again. `reason` is a short code for logs; messages of a file system or a cloud
 * service can contain paths, bucket names and account ids, so they are never copied.
 */
export class StorageUnavailableError extends Error {
  constructor(readonly reason: string) {
    super('The upload storage is not available.');
    this.name = 'StorageUnavailableError';
  }
}

/** The bytes that came back are not the bytes that were stored. */
export class StorageIntegrityError extends Error {
  constructor() {
    super('The stored upload is damaged.');
    this.name = 'StorageIntegrityError';
  }
}

export class ObjectTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`The upload exceeds ${maxBytes} bytes.`);
    this.name = 'ObjectTooLargeError';
  }
}

export interface StoredObject {
  key: string;
  bytes: number;
  modifiedAt: Date;
}

export interface PutResult {
  bytes: number;
  /** Of the bytes as they arrived, in hex. */
  sha256: string;
  /** The first bytes, for checking what the content really is. */
  head: Buffer;
}

export interface PutOptions {
  maxBytes: number;
  /** Aborted when the sender goes away. */
  signal?: AbortSignal;
}

/**
 * Where uploads wait until a worker has read them. Keys are made by uploadKey and never by a user.
 * Every method throws only the errors above (and what `signal` was aborted with).
 */
export interface ObjectStore {
  readonly kind: 'local' | 's3';
  /** Streams one object in constant memory. Resolves when it is stored completely; otherwise nothing is left behind. */
  put(key: string, source: Readable, options: PutOptions): Promise<PutResult>;
  /** The object's bytes. Errors while reading are StorageUnavailableError as well. */
  open(key: string): Promise<Readable>;
  /** Removes an object; one that is already gone is fine. */
  delete(key: string): Promise<void>;
  /** Every upload in the store, whoever it belongs to. For the clean-up sweep only. */
  list(): AsyncIterable<StoredObject>;
  /** Throws StorageUnavailableError when the store cannot be used. For the readiness check. */
  check(): Promise<void>;
}
