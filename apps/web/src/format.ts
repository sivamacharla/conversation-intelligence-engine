/** Splits text into plain runs and redaction placeholders such as [EMAIL] so the UI can mark them. */
const PLACEHOLDER = /\[(EMAIL|PHONE|CARD|SSN|DOB|IP|ACCOUNT|SPOKEN_NUMBER|NUMBER)\]/g;

export type TextPart = { kind: 'text'; value: string } | { kind: 'redacted'; value: string; type: string };

export function splitRedactions(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(PLACEHOLDER)) {
    const index = match.index;
    if (index > last) parts.push({ kind: 'text', value: text.slice(last, index) });
    parts.push({ kind: 'redacted', value: match[0], type: match[1]! });
    last = index + match[0].length;
  }
  if (last < text.length) parts.push({ kind: 'text', value: text.slice(last) });
  return parts;
}

export interface MaskSpan {
  type: string;
  start: number;
  end: number;
}

/**
 * Splits text using the mask positions the server recorded. Placeholder-shaped text outside a span
 * (for example "[SSN]" typed by a customer) stays plain text.
 */
const MASK_TYPES = new Set(['EMAIL', 'PHONE', 'CARD', 'SSN', 'DOB', 'IP', 'ACCOUNT', 'SPOKEN_NUMBER', 'NUMBER']);

/** A span is used only if it has legal integer bounds, a known type, and covers exactly "[TYPE]" (N13). */
function validSpan(text: string, span: MaskSpan): boolean {
  return (
    Number.isInteger(span.start) &&
    Number.isInteger(span.end) &&
    span.start >= 0 &&
    span.end > span.start &&
    span.end <= text.length &&
    MASK_TYPES.has(span.type) &&
    text.slice(span.start, span.end) === `[${span.type}]`
  );
}

export function splitBySpans(text: string, spans: readonly MaskSpan[]): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const span of spans.filter((s) => validSpan(text, s)).sort((a, b) => a.start - b.start)) {
    // Overlapping spans: the earlier one wins, later overlapping ones are ignored.
    if (span.start < last) continue;
    if (span.start > last) parts.push({ kind: 'text', value: text.slice(last, span.start) });
    parts.push({ kind: 'redacted', value: text.slice(span.start, span.end), type: span.type });
    last = span.end;
  }
  if (last < text.length) parts.push({ kind: 'text', value: text.slice(last) });
  return parts;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** Formats an ISO instant; anything that is not a valid instant renders as "—" instead of throwing (N11). */
export function formatDateTime(iso: string | null | undefined, timeZone?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };
  try {
    return new Intl.DateTimeFormat('en-US', { ...options, ...(timeZone && !/^UTC[+-]/.test(timeZone) ? { timeZone } : {}) }).format(date);
  } catch {
    // An unknown time zone: show the instant in the browser's zone rather than nothing.
    return new Intl.DateTimeFormat('en-US', options).format(date);
  }
}

export function formatClock(ms: number | null): string | null {
  if (ms === null) return null;
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function totalRedactions(counts: Record<string, number>): number {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

/** Turns a date input value (YYYY-MM-DD) into an ISO instant at UTC midnight, or the next day's for an exclusive end. */
export function dayToIso(day: string, endExclusive = false): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return undefined;
  const [year, month, dayOfMonth] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(year, month - 1, dayOfMonth));
  // Date rolls impossible dates over (2026-02-30 becomes March 2); reject them instead (N12).
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== dayOfMonth) return undefined;
  if (endExclusive) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString();
}

export function newIdempotencyKey(): string {
  return `web-${crypto.randomUUID()}`;
}

/**
 * Splits a segment's text around an evidence span for highlighting. Returns null when the span does
 * not fit the text or does not match the quote, so a stale or wrong span is never highlighted.
 */
export function evidenceParts(text: string, start: number, end: number, quote: string): [string, string, string] | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || start >= end) return null;
  if (text.slice(start, end) !== quote) return null;
  return [text.slice(0, start), text.slice(start, end), text.slice(end)];
}

/** "42%" for a share between 0 and 1; "—" for anything else. */
export function formatShare(share: number): string {
  return Number.isFinite(share) && share >= 0 && share <= 1 ? `${Math.round(share * 100)}%` : '—';
}

export const FIELD_LABELS: Record<string, string> = {
  intent: 'Intent',
  product: 'Product',
  issue: 'Issue',
  sentiment: 'Sentiment',
  urgency: 'Urgency',
  resolution: 'Resolution',
  nextStep: 'Next step',
};

/** Human wording for review reasons and flags stored as codes. */
export function describeReason(code: string): string {
  const [kind, detail] = code.split(':');
  const known: Record<string, string> = {
    no_valid_evidence: 'No quote from the conversation supports this.',
    empty_value: 'The value was empty.',
    evidence_in_suspected_injection: 'Only supported by text that tries to instruct the model.',
    courtesy_only: 'The quote is only polite. It shows no feeling.',
    not_said_by_customer: 'The quote is not from the customer.',
    promise_not_outcome: 'The quote is a promise or a possibility, not something that was done.',
    contradicted_later: 'The customer says otherwise later in the conversation.',
    no_statement_of_time: 'The quote does not say how urgent it is.',
    conflicting_signals: 'The conversation points both ways.',
    not_in_catalogue: 'This is not one of your product names.',
    suspected_prompt_injection: 'The conversation contains text that tries to instruct the model.',
    evidence_reanchored: 'Some quotes were found at different positions than the model gave.',
    validation_errors: 'Some model output failed validation and was removed.',
    transcript_truncated: 'The conversation was too long; only its start and end were analysed.',
  };
  if (known[code]) return known[code];
  if (kind?.startsWith('critic_')) return `Reviewer ${kind.slice(7)}: ${(detail ?? '').replaceAll('_', ' ')}.`;
  return code.replaceAll('_', ' ');
}

/** A rate with its 95% interval, e.g. "42% (36–48%)"; "—" when there is no denominator. */
export function formatRate(rate: { rate: number | null; low: number | null; high: number | null }): string {
  if (rate.rate === null) return '—';
  const p = (x: number) => `${Math.round(x * 100)}`;
  return rate.low === null || rate.high === null ? `${p(rate.rate)}%` : `${p(rate.rate)}% (${p(rate.low)}–${p(rate.high)}%)`;
}

/** A signed difference in percentage points, e.g. "+6.2 pts". */
export function formatPoints(d: number | null): string {
  if (d === null) return '—';
  const v = Math.round(d * 1000) / 10;
  return `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v).toFixed(1)} pts`;
}

export function formatUsd(usd: number): string {
  return usd < 0.01 && usd > 0 ? '<$0.01' : `$${usd.toFixed(2)}`;
}

export const WARNING_LABELS: Record<string, string> = {
  below_minimum_support: 'Too few conversations to compare',
  unequal_group_sizes: 'Group sizes differ a lot',
  difference_not_significant: 'Difference not significant',
  reverses_within_strata: 'Reverses within subgroups (Simpson’s paradox)',
};

export const TREND_LABELS: Record<string, string> = { rising: 'Rising', falling: 'Falling', stable: 'No significant change', insufficient_data: 'Not enough data' };

export const JOB_LABELS: Record<'queued' | 'running' | 'completed' | 'failed' | 'cancelled', string> = { queued: 'Waiting', running: 'Processing', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled' };

const JOB_ERRORS: Record<string, string> = {
  empty_audio: 'The recording contains no sound.',
  unsupported_format: 'This is not a WAV or MP3 recording this app can read.',
  extension_mismatch: 'The content does not match the file extension.',
  corrupted_audio: 'The recording is damaged or was cut off.',
  too_long: 'The recording is longer than the limit.',
  too_short: 'The recording is too short.',
  no_speech: 'No speech was found in the recording.',
  spending_limit: 'The spending limit does not allow this.',
  upload_missing: 'The uploaded file no longer exists. Upload it again.',
  storage_unavailable: 'The upload storage could not be reached.',
  upload_damaged: 'The stored file was damaged. Upload it again.',
  upload_foreign: 'The stored file does not belong to this job. Upload it again.',
  conversation_deleted: 'The conversation was deleted while it was being processed.',
  authorization_revoked: 'The person who uploaded this no longer has access.',
  attempts_exhausted: 'Processing failed several times and was stopped.',
  internal_error: 'Something went wrong while processing this.',
  worker_lost: 'The worker stopped before it finished.',
  timeout: 'Processing took too long.',
  rate_limited: 'The transcription service is busy.',
  unavailable: 'The transcription service could not be reached.',
  auth: 'The transcription service refused its credentials.',
  invalid_output: 'The transcription service sent an unusable answer.',
  rejected: 'The transcription service refused the recording.',
};
/** Why a background job failed, in words. Failures of the transcription service arrive as "transcription_" and its reason. */
export function describeJobError(code: string): string {
  const reason = code.replace(/^transcription_/, '');
  return Object.hasOwn(JOB_ERRORS, reason) ? JOB_ERRORS[reason]! : `Error: ${code.replaceAll('_', ' ')}.`;
}

export type AnswerPart = { kind: 'text'; value: string } | { kind: 'cite'; id: string };

/**
 * Splits an answer into text and citation markers like [r1] or [e2], so citations can be rendered
 * as links to their sources. Markers that name no known source stay plain text.
 */
export function splitCitations(text: string, known: ReadonlySet<string>): AnswerPart[] {
  const parts: AnswerPart[] = [];
  let last = 0;
  for (const m of text.matchAll(/\[((?:r|e)\d{1,3})\]/g)) {
    if (!known.has(m[1]!)) continue;
    if (m.index > last) parts.push({ kind: 'text', value: text.slice(last, m.index) });
    parts.push({ kind: 'cite', id: m[1]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ kind: 'text', value: text.slice(last) });
  return parts;
}
