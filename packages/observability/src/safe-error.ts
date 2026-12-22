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

/**
 * A V8 stack frame line: "    at fn (path:line:col)" or "    at path:line:col". Only the function
 * name (identifier-like) and the file's base name are kept, never directories (user names) or
 * anything else on the line.
 */
const FRAME = /^ {4}at (?:(?<fn>[A-Za-z_$][\w$.<>[\] ]{0,99}) \()?(?<loc>(?:file:\/\/\/?|node:)?[^\s()]+?):(?<line>\d+):(?<col>\d+)\)?$/;

/**
 * Stack frames, trusted only after the exact error header (N09). V8 writes "Name: message" before
 * the frames, and the message may itself contain lines that look like frames ("    at <text>"),
 * so the header is skipped by matching it literally. If the stack does not start with the header
 * (the message or name changed after capture), no frame is trusted.
 */
function frames(error: Error): string[] | undefined {
  const stack = error.stack;
  if (!stack) return undefined;
  const header = error.message ? `${error.name}: ${error.message}` : error.name;
  if (!stack.startsWith(`${header}\n`)) return undefined;
  const out: string[] = [];
  for (const line of stack.slice(header.length + 1).split('\n')) {
    const m = FRAME.exec(line);
    if (!m?.groups) continue;
    const file = m.groups.loc!.replace(/^file:\/\/\/?/, '').split(/[\\/]/).pop()!;
    if (!/^[\w.@-]{1,80}$/.test(file)) continue;
    out.push(`${m.groups.fn ?? '<anonymous>'} (${file}:${m.groups.line}:${m.groups.col})`);
    if (out.length >= MAX_FRAMES) break;
  }
  return out.length ? out : undefined;
}

/** Reduces an error to a log-safe description. */
export function toSafeErrorLog(error: unknown, depth = 0): SafeErrorLog {
  if (!(error instanceof Error)) return { type: error === null ? 'null' : typeof error };
  const out: SafeErrorLog = { type: error.constructor.name || 'Error' };
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && CODE.test(code)) out.code = code;
  const sqlState = SQLSTATE_IN_TEXT.exec(error.message)?.[1];
  if (sqlState) out.sqlState = sqlState;
  const stackFrames = frames(error);
  if (stackFrames) out.frames = stackFrames;
  if (depth < 2 && error.cause !== undefined) out.cause = toSafeErrorLog(error.cause, depth + 1);
  return out;
}

/** The only values toSafeLogMessage returns. */
export const DRIVER_MESSAGE_CATEGORIES = ['pool_timeout', 'connection_error', 'engine_error', 'query_error', 'other'] as const;
export type DriverMessageCategory = (typeof DRIVER_MESSAGE_CATEGORIES)[number];

/**
 * Classifies a driver or ORM message into a fixed category (N10). The text itself is never logged:
 * even "plain words" can be a user name or a value. Order matters ("connection pool" is a pool
 * timeout, not a connection error).
 */
export function toSafeLogMessage(message: string): DriverMessageCategory {
  if (/\bpool\b|timed out fetching a new connection/i.test(message)) return 'pool_timeout';
  if (/connect|connection|ECONNREFUSED|ECONNRESET|ETIMEDOUT|closed|terminat|reach database server|server has gone away/i.test(message)) return 'connection_error';
  if (/\bengine\b|panic|crash/i.test(message)) return 'engine_error';
  if (/query|statement|invocation|constraint|syntax|column|relation|transaction/i.test(message)) return 'query_error';
  return 'other';
}

/** Allowlisted SQLSTATE in a message, if any. */
export function sqlStateOf(message: string): string | undefined {
  return SQLSTATE_IN_TEXT.exec(message)?.[1];
}
