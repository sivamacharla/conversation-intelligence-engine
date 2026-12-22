import { z } from 'zod';

/** Stable, machine-readable error codes. Messages are for humans and may change. */
export const ERROR_CODES = {
  unauthenticated: 401,
  forbidden: 403,
  /** Access was removed while an upload was running; rows committed before that are kept. */
  authorization_revoked: 403,
  csrf_header_missing: 403,
  not_found: 404,
  conflict: 409,
  idempotency_key_reused: 409,
  /** Another request with this Idempotency-Key is still running. Retry after `Retry-After` seconds. */
  idempotency_request_in_progress: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  validation_failed: 422,
  invalid_file: 422,
  rate_limited: 429,
  internal_error: 500,
  service_unavailable: 503,
  /** Ingestion stopped before it finished (lost lease or interrupted upload). Retrying with the same key recovers. */
  ingestion_interrupted: 503,
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof ERROR_CODES;

export const ApiErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

/** Thrown by route handlers and services; mapped to an HTTP response by the API error handler. */
export class AppError extends Error {
  readonly statusCode: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = ERROR_CODES[code];
  }
}
