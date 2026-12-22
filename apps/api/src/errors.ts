import { AppError, ERROR_CODES, type ApiErrorBody, type ErrorCode } from '@cie/contracts';
import { InvalidCursorError } from '@cie/db';
import { toSafeErrorLog } from '@cie/observability';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

function body(code: ErrorCode, message: string, requestId: string, details?: unknown): ApiErrorBody {
  return { error: { code, message, requestId, ...(details === undefined ? {} : { details }) } };
}

function send(reply: FastifyReply, request: FastifyRequest, code: ErrorCode, message: string, details?: unknown) {
  return reply.code(ERROR_CODES[code]).send(body(code, message, request.id, details));
}

/** Maps every error to `{ error: { code, message, requestId, details? } }`. Internal details never leak. */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | AppError | ZodError | Error, request, reply) => {
    if (error instanceof AppError) {
      const retryAfter = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
      if (typeof retryAfter === 'number') reply.header('retry-after', String(retryAfter));
      return send(reply, request, error.code, error.message, error.details);
    }
    if (error instanceof ZodError) {
      // Zod messages describe the rule, not the input value.
      const issues = error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      return send(reply, request, 'validation_failed', 'The request is invalid.', { issues });
    }
    if (error instanceof InvalidCursorError) return send(reply, request, 'validation_failed', 'The cursor is invalid.');

    const fastifyError = error as FastifyError;
    const status = fastifyError.statusCode ?? 500;
    switch (true) {
      case fastifyError.code === 'FST_REQ_FILE_TOO_LARGE' || status === 413:
        return send(reply, request, 'payload_too_large', 'The upload is too large.');
      case fastifyError.code === 'FST_INVALID_MULTIPART_CONTENT_TYPE' || status === 415 || status === 406:
        return send(reply, request, 'unsupported_media_type', 'Unsupported content type.');
      case status === 429:
        return send(reply, request, 'rate_limited', 'Too many requests. Try again shortly.');
      case status === 404:
        return send(reply, request, 'not_found', 'Not found.');
      case status >= 400 && status < 500:
        return send(reply, request, 'validation_failed', 'The request could not be processed.');
      default:
        // Never log the error object itself: ORM and driver messages quote statement arguments.
        request.log.error({ err: toSafeErrorLog(error) }, 'unhandled error');
        return send(reply, request, 'internal_error', 'Something went wrong. Quote the request ID if you report it.');
    }
  });

  app.setNotFoundHandler((request, reply) => send(reply, request, 'not_found', 'Route not found.'));
}
