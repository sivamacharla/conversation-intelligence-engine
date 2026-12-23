import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { MultipartFile } from '@fastify/multipart';
import { AppError } from '@cie/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from './config';

const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/** Disk full, not mounted, not writable and the like: the server's problem, not the file's. */
const STORAGE_ERRORS = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EEXIST', 'EIO', 'EBUSY', 'EMFILE', 'ENFILE']);

export interface StoredUpload {
  path: string;
  fileName: string;
  bytes: number;
  sha256: string;
  /** The first bytes, for checking what the content really is. */
  head: Buffer;
  /** Text fields sent before the file. */
  fields: Record<string, string>;
}

/**
 * Streams one uploaded file to private storage: constant memory, hashed and counted on the way,
 * stopped when the client goes away or the limit is passed. The stored name is random, so nothing
 * of the original name reaches the file system. Anything that goes wrong leaves no file behind.
 */
export async function storeUpload(request: FastifyRequest, reply: FastifyReply, config: AppConfig, options: { maxBytes: number; extensions: readonly string[] }): Promise<StoredUpload> {
  const { maxBytes, extensions } = options;
  const tooLarge = () => new AppError('payload_too_large', `The file exceeds the ${maxBytes}-byte limit.`);
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes + MULTIPART_OVERHEAD_BYTES) throw tooLarge();
  if (!request.isMultipart()) throw new AppError('unsupported_media_type', 'Send the file as multipart/form-data in a field named "file".');
  const part: MultipartFile | undefined = await request.file({ limits: { fileSize: maxBytes + 1, files: 1, fields: 10, fieldSize: 1_024 } });
  if (!part) throw new AppError('invalid_file', 'No file was attached. Use a form field named "file".');
  const refuse = (error: AppError): never => {
    part.file.resume();
    throw error;
  };
  if (part.fieldname !== 'file') refuse(new AppError('invalid_file', 'Use a form field named "file".'));
  const name = part.filename.toLowerCase();
  if (!extensions.some((ext) => name.endsWith(ext))) refuse(new AppError('unsupported_media_type', `Accepted file types: ${extensions.join(', ')}.`));
  const path = join(config.ingestStorageDir, `${crypto.randomUUID()}.upload`);
  const hash = createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) return callback(tooLarge());
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  // A client that disconnects mid-upload may never end the stream: stop on the response closing.
  const abort = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableEnded) abort.abort();
  };
  reply.raw.once('close', onClose);
  try {
    await mkdir(config.ingestStorageDir, { recursive: true, mode: 0o700 });
    await pipeline(part.file, meter, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: abort.signal });
    if (bytes === 0) throw new AppError('invalid_file', 'The file is empty.');
    const file = await open(path, 'r');
    const head = Buffer.alloc(Math.min(bytes, 4_096));
    try {
      await file.read(head, 0, head.length, 0);
    } finally {
      await file.close();
    }
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(part.fields)) if (value && !Array.isArray(value) && value.type === 'field' && typeof value.value === 'string') Object.defineProperty(fields, key, { value: value.value, enumerable: true });
    return { path, fileName: part.filename, bytes, sha256: hash.digest('hex'), head, fields };
  } catch (error) {
    await rm(path, { force: true }).catch(() => undefined);
    part.file.resume();
    const code = (error as { code?: string }).code ?? '';
    if (STORAGE_ERRORS.has(code)) {
      // The code only: the message of a file system error contains the path.
      request.log.error({ code }, 'upload storage failed');
      throw new AppError('service_unavailable', 'The upload could not be stored. Try again later.');
    }
    throw (error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE' ? tooLarge() : error;
  } finally {
    reply.raw.off('close', onClose);
  }
}
