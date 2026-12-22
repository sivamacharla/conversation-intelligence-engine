import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

/** Paths whose values are always replaced, wherever they appear in a log object. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  '*.password',
  '*.token',
  '*.apiKey',
  '*.secret',
  '*.authorization',
  '*.cookie',
  '*.databaseUrl',
];

export type Scrubber = (value: string) => string;

export interface CreateLoggerOptions {
  name: string;
  level?: string;
  /** Applied to every string in every log line (message, fields, error messages and stacks). */
  scrub?: Scrubber;
  destination?: DestinationStream;
  base?: Record<string, unknown>;
}

const MAX_DEPTH = 6;

/**
 * pino runs `formatters.log` before its serializers, so errors are serialized here (message and
 * stack scrubbed) and only plain objects and arrays are walked; other objects (Date, Buffer) pass through.
 */
export function scrubDeep(value: unknown, scrub: Scrubber, depth = 0): unknown {
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') return value;
  // Deeper structures are not walked, so they are not passed through unscrubbed either (Phase B).
  if (depth >= MAX_DEPTH) return '[Truncated]';
  if (value instanceof Error) {
    // Keep the prototype so pino's error serializer still reports the right type.
    const clone = Object.create(Object.getPrototypeOf(value) as object) as Error & { code?: unknown };
    clone.message = scrub(value.message);
    if (value.stack) clone.stack = scrub(value.stack);
    const code = (value as { code?: unknown }).code;
    if (typeof code === 'string') clone.code = code;
    return clone;
  }
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, scrub, depth + 1));
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) out[key] = scrubDeep(inner, scrub, depth + 1);
  return out;
}

/**
 * Creates a JSON logger that never emits credentials and passes every string through `scrub`.
 * Callers must still avoid logging transcript text; scrubbing is defence in depth, not a licence.
 */
export function createLogger(options: CreateLoggerOptions): Logger {
  const scrub = options.scrub ?? ((s: string) => s);
  const config: LoggerOptions = {
    name: options.name,
    level: options.level ?? 'info',
    base: { service: options.name, ...options.base },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
      log: (object) => scrubDeep(object, scrub) as Record<string, unknown>,
    },
    hooks: {
      logMethod(args, method) {
        const cleaned = args.map((arg: unknown) => (typeof arg === 'string' ? scrub(arg) : arg));
        method.apply(this, cleaned as Parameters<typeof method>);
      },
    },
  };
  return options.destination ? pino(config, options.destination) : pino(config);
}
