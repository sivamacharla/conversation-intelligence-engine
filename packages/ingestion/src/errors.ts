/** A whole-file problem: the batch cannot be processed (as opposed to a rejected row). */
export class IngestionFileError extends Error {
  /** Counts reached before the failure, if any rows were already persisted. */
  progress?: unknown;
  constructor(
    readonly code: 'unsupported_media_type' | 'invalid_file' | 'payload_too_large',
    message: string,
  ) {
    super(message);
    this.name = 'IngestionFileError';
  }
}
