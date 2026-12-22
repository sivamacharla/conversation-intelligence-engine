/**
 * What may be logged about an unexpected error. Error messages are never included: database and
 * ORM errors quote the statement's arguments (transcript text, identifiers) and failing rows, and
 * driver errors can quote connection details. The type, machine-readable codes and stack frames
 * are enough to find the failing code path together with the request ID.
 */
export interface SafeErrorLog {
  type: string;
  code?: string;
  sqlState?: string;
  frames?: string[];
  cause?: SafeErrorLog;
}

const CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MAX_FRAMES = 15;

/**
 * SQLSTATE values worth reporting. Only these exact codes are extracted from a message, so free text
 * that happens to look like a code is never copied into the log.
 */
const KNOWN_SQLSTATES = [
  '08000', '08001', '08003', '08006', '22021', '22P02', '22P05', '23502', '23503', '23505', '23514',
  '25P02', '40001', '40P01', '53300', '57014', '57P01', '57P02', '57P03', 'P0001',
] as const;
const SQLSTATE_IN_TEXT = new RegExp(`(?<![0-9A-Z])(${KNOWN_SQLSTATES.join('|')})(?![0-9A-Z])`);

function frames(stack: string | undefined): string[] | undefined {
  if (!stack) return undefined;
  const lines = stack
    .split('\n')
    .filter((line) => /^\s+at\s/.test(line))
    .map((line) => line.trim())
    .slice(0, MAX_FRAMES);
  return lines.length ? lines : undefined;
}

/** Reduces an error to a log-safe description. */
export function toSafeErrorLog(error: unknown, depth = 0): SafeErrorLog {
  if (!(error instanceof Error)) return { type: error === null ? 'null' : typeof error };
  const out: SafeErrorLog = { type: error.constructor.name || 'Error' };
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && CODE.test(code)) out.code = code;
  const sqlState = SQLSTATE_IN_TEXT.exec(error.message)?.[1];
  if (sqlState) out.sqlState = sqlState;
  const stackFrames = frames(error.stack);
  if (stackFrames) out.frames = stackFrames;
  if (depth < 2 && error.cause !== undefined) out.cause = toSafeErrorLog(error.cause, depth + 1);
  return out;
}

/**
 * Reduces a free-text driver or ORM message to something loggable: the first line only, and only if
 * it is plain words (no quotes, brackets or backticks, which is where values appear).
 */
export function toSafeLogMessage(message: string): string {
  const first = message.trim().split('\n', 1)[0] ?? '';
  return /^[A-Za-z0-9 ,.:;_-]{1,200}$/.test(first) ? first : 'details withheld';
}

/** Allowlisted SQLSTATE in a message, if any. */
export function sqlStateOf(message: string): string | undefined {
  return SQLSTATE_IN_TEXT.exec(message)?.[1];
}
