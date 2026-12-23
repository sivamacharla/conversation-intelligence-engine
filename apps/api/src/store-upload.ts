import type { MultipartFile } from '@fastify/multipart';
import { AppError } from '@cie/contracts';
import { ObjectTooLargeError, StorageUnavailableError, uploadKey, type ObjectStore } from '@cie/storage';
import type { FastifyReply, FastifyRequest } from 'fastify';

const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export interface StoredUpload {
  /** Where it is stored: names the organization and nothing of the file. */
  key: string;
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
 * stopped when the client goes away or the limit is passed. The stored name is the organization and
 * a random id, so nothing of the original name reaches the storage. Anything that goes wrong leaves
 * no file behind.
 */
export async function storeUpload(request: FastifyRequest, reply: FastifyReply, store: ObjectStore, organizationId: string, options: { maxBytes: number; extensions: readonly string[] }): Promise<StoredUpload> {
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
  const key = uploadKey(organizationId);
  // A client that disconnects mid-upload may never end the stream: stop on the response closing.
  const abort = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableEnded) abort.abort();
  };
  reply.raw.once('close', onClose);
  try {
    const stored = await store.put(key, part.file, { maxBytes, signal: abort.signal });
    if (stored.bytes === 0) {
      await store.delete(key).catch(() => undefined);
      throw new AppError('invalid_file', 'The file is empty.');
    }
    const fields: Record<string, string> = {};
    for (const [name, value] of Object.entries(part.fields)) if (value && !Array.isArray(value) && value.type === 'field' && typeof value.value === 'string') Object.defineProperty(fields, name, { value: value.value, enumerable: true });
    return { key, fileName: part.filename, ...stored, fields };
  } catch (error) {
    part.file.resume();
    if (error instanceof StorageUnavailableError) {
      // The code only: messages of a file system or a cloud service contain paths and bucket names.
      request.log.error({ storage: store.kind, code: error.reason }, 'upload storage failed');
      throw new AppError('service_unavailable', 'The upload could not be stored. Try again later.');
    }
    throw error instanceof ObjectTooLargeError || (error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE' ? tooLarge() : error;
  } finally {
    reply.raw.off('close', onClose);
  }
}
