import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { UPLOAD_KEY } from './keys';
import { guarded, meter } from './stream';
import { ObjectMissingError, StorageUnavailableError, type ObjectStore, type PutOptions, type PutResult, type StoredObject } from './types';

export interface S3StoreConfig {
  bucket: string;
  region: string;
  /** Put before every key, for example "staging/". */
  prefix?: string;
  /** For S3-compatible services. Without it, AWS. */
  endpoint?: string;
  forcePathStyle?: boolean;
  /** Without it the bucket's own default encryption applies. */
  kmsKeyId?: string;
  /** For tests. Otherwise the AWS default chain: a task role, never a key in this application's settings. */
  credentials?: S3ClientConfig['credentials'];
  requestTimeoutMs?: number;
  maxAttempts?: number;
}

/** Parts of 8 MB, two at a time: 16 MB of memory for an upload of any size. Smaller uploads are one request. */
const PART_BYTES = 8 * 1024 * 1024;

const nameOf = (error: unknown): string => {
  const e = error as { name?: string; Code?: string; code?: string; $metadata?: { httpStatusCode?: number } } | null;
  const name = [e?.Code, e?.name, e?.code].find((n) => typeof n === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,48}$/.test(n) && n !== 'Error');
  return name ?? (e?.$metadata?.httpStatusCode ? `http_${e.$metadata.httpStatusCode}` : 'unknown');
};

const closedEarly = (error: unknown) => ['ABORT_ERR', 'ERR_STREAM_PREMATURE_CLOSE'].includes((error as { code?: string } | null)?.code ?? '');

/**
 * Objects in one private bucket. S3 checks a SHA-256 of every part it receives, and the client checks
 * the checksum of what it reads. A failed or cancelled upload is aborted, so its parts are not kept
 * (and paid for); the bucket's lifecycle rule removes those of a process that died.
 */
export class S3Store implements ObjectStore {
  readonly kind = 's3' as const;
  private readonly client: S3Client;
  private readonly prefix: string;

  constructor(private readonly config: S3StoreConfig) {
    this.prefix = config.prefix ?? '';
    this.client = new S3Client({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      forcePathStyle: config.forcePathStyle ?? false,
      ...(config.credentials ? { credentials: config.credentials } : {}),
      maxAttempts: config.maxAttempts ?? 4,
      requestHandler: { connectionTimeout: 5_000, requestTimeout: config.requestTimeoutMs ?? 60_000, throwOnRequestTimeout: true },
    });
  }

  private full(key: string): string {
    // Unlike a folder, a bucket has no uploads from before keys had an owner.
    if (!UPLOAD_KEY.test(key)) throw new StorageUnavailableError('invalid_key');
    return this.prefix + key;
  }

  async put(key: string, source: Readable, options: PutOptions): Promise<PutResult> {
    const Key = this.full(key);
    const m = meter(options.maxBytes);
    const upload = new Upload({
      client: this.client,
      params: { Bucket: this.config.bucket, Key, Body: m.stream, ContentType: 'application/octet-stream', ChecksumAlgorithm: 'SHA256', ...(this.config.kmsKeyId ? { ServerSideEncryption: 'aws:kms' as const, SSEKMSKeyId: this.config.kmsKeyId } : {}) },
      partSize: PART_BYTES,
      queueSize: 2,
      leavePartsOnError: false,
    });
    // Reading from the sender and sending to S3 fail separately, and either tears down the other. What
    // counts is the cause: a stream that was closed early is only the echo of a failure on the S3 side.
    let cause: unknown = null;
    let echo: unknown = null;
    const reading = pipeline(source, m.stream, { signal: options.signal, end: true }).catch(async (error: unknown) => {
      if (!options.signal?.aborted && closedEarly(error)) {
        echo = error;
        return;
      }
      cause ??= error;
      await upload.abort().catch(() => undefined);
    });
    let sent = false;
    const sending = upload.done().then(() => void (sent = true)).catch((error: unknown) => {
      if (!closedEarly(error)) cause ??= new StorageUnavailableError(nameOf(error));
      m.stream.destroy();
    });
    await Promise.all([reading, sending]);
    if (cause === null && echo === null && sent) return m.result();
    // S3 may have completed the object just before the sender went away.
    await this.delete(key).catch(() => undefined);
    throw (cause ?? echo ?? new StorageUnavailableError('unknown')) as Error;
  }

  async open(key: string): Promise<Readable> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: this.full(key), ChecksumMode: 'ENABLED' }));
      return guarded(r.Body as Readable, nameOf);
    } catch (error) {
      if (error instanceof StorageUnavailableError) throw error;
      // Only this one answer means the object is gone. "Access denied" can mean expired credentials, a
      // wrong policy, or a missing object seen without permission to list: the upload may be fine.
      if (['NoSuchKey', 'NotFound'].includes(nameOf(error))) throw new ObjectMissingError();
      throw new StorageUnavailableError(nameOf(error));
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: this.full(key) }));
    } catch (error) {
      if (error instanceof StorageUnavailableError) throw error;
      if (nameOf(error) !== 'NoSuchKey') throw new StorageUnavailableError(nameOf(error));
    }
  }

  async *list(): AsyncGenerator<StoredObject> {
    let ContinuationToken: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.config.bucket, Prefix: `${this.prefix}org/`, ContinuationToken })).catch((error: unknown) => {
        throw new StorageUnavailableError(nameOf(error));
      });
      for (const o of page.Contents ?? []) {
        const key = (o.Key ?? '').slice(this.prefix.length);
        if (UPLOAD_KEY.test(key) && o.LastModified) yield { key, bytes: o.Size ?? 0, modifiedAt: o.LastModified };
      }
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
  }

  async check(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.config.bucket })).catch((error: unknown) => {
      throw new StorageUnavailableError(nameOf(error));
    });
  }
}
