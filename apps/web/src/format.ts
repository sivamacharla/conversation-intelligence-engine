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
export function splitBySpans(text: string, spans: readonly MaskSpan[]): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    if (span.start < last || span.end > text.length || span.end <= span.start) continue;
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

export function formatDateTime(iso: string | null | undefined, timeZone?: string | null): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(timeZone && !/^UTC[+-]/.test(timeZone) ? { timeZone } : {}),
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  if (endExclusive) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString();
}

export function newIdempotencyKey(): string {
  return `web-${crypto.randomUUID()}`;
}
