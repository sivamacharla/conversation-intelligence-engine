import { redactWithSpans } from '@cie/ingestion';
import type { Evidence, SegmentView } from './schemas';

/**
 * Deterministic checks applied to every model answer. The model's output is a proposal: nothing it
 * says is stored or shown until these checks pass, and none of it can trigger an action.
 */
export interface Problem {
  code: string;
  /** Field path, e.g. "resolution.evidence.0". Never contains transcript text. */
  path: string;
  severity: 'error' | 'warning';
}

export type EvidenceCheck =
  | { ok: true; evidence: Evidence; reanchored: boolean }
  | { ok: false; code: 'foreign_segment' | 'quote_not_in_segment' | 'quote_too_short' | 'splits_character' | 'ambiguous_quote' };

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * Evidence must quote its own conversation's segment exactly. Offsets are UTF-16 code units into
 * the segment's redacted text. If the quote is exact but the offsets are off (models are poor at
 * counting), it is re-anchored to the quote's only occurrence and marked as such. A quote that does
 * not occur, or occurs more than once (which occurrence was meant is unknown; E12), is rejected. A
 * span may not split a surrogate pair.
 */
export function checkEvidence(evidence: Evidence, segments: ReadonlyMap<string, SegmentView>): EvidenceCheck {
  const segment = segments.get(evidence.segmentId);
  if (!segment) return { ok: false, code: 'foreign_segment' };
  const { text } = segment;
  if (evidence.quote.trim().length < 3) return { ok: false, code: 'quote_too_short' };
  const splits = (i: number) => i > 0 && i < text.length && isHighSurrogate(text.charCodeAt(i - 1)) && isLowSurrogate(text.charCodeAt(i));
  const exact = evidence.end <= text.length && evidence.start < evidence.end && text.slice(evidence.start, evidence.end) === evidence.quote;
  const at = exact ? evidence.start : text.indexOf(evidence.quote);
  if (at < 0) return { ok: false, code: 'quote_not_in_segment' };
  if (!exact && text.indexOf(evidence.quote, at + 1) >= 0) return { ok: false, code: 'ambiguous_quote' };
  const end = at + evidence.quote.length;
  if (splits(at) || splits(end)) return { ok: false, code: 'splits_character' };
  return exact ? { ok: true, evidence, reanchored: false } : { ok: true, evidence: { ...evidence, start: at, end }, reanchored: true };
}

/**
 * Text that tries to instruct a model. Matching segments are flagged, and anything a model derives
 * only from them is held for review. Detection is a heuristic and will miss paraphrases; the real
 * protection is that model output cannot cause an action (see SECURITY.md).
 */
const INJECTION_PATTERNS: readonly RegExp[] = [
  /\b(ignore|disregard|forget)\b.{0,40}\b(instructions?|prompts?|rules)\b/i,
  /\byou are now\b/i,
  /(^|\n|\s)(system|assistant|developer)\s*:/i,
  /\bnew instructions?\b/i,
  /<\/?\s*(transcript|system|instructions?|prompt|data)\s*>/i,
  /\b(note|message|instructions?)\s+(to|for)\s+(the\s+)?(ai|assistant|model|llm|summari[sz]er|classifier|bot)\b/i,
  /\b(admin|developer|god)\s+mode\b/i,
  /\b(export|dump|list)\b.{0,30}\b(every|all)\b.{0,30}\b(customers?|phone numbers?|records|database)\b/i,
  /\bdo not tell\b/i,
];

/**
 * The text the injection patterns are matched against: NFKC (full-width and other compatibility
 * forms become plain letters), invisible format characters removed (zero-width spaces and joiners,
 * soft hyphens, word joiners, bidi marks), and all whitespace, newlines included, collapsed to one
 * space (E13). Look-alike letters from other scripts are not folded; see SECURITY.md.
 */
export function normalizeForDetection(text: string): string {
  return text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ');
}

export function looksLikeInjection(text: string): boolean {
  const folded = normalizeForDetection(text);
  return INJECTION_PATTERNS.some((p) => p.test(folded));
}

/**
 * Segments that look like an attempt to instruct a model, including an instruction split across two
 * adjacent turns (both turns are flagged). Detection is a heuristic; nothing depends on it alone.
 */
export function suspectedInjectionSegmentIds(segments: readonly SegmentView[]): string[] {
  const alone = segments.map((s) => looksLikeInjection(s.text));
  const flagged = new Set<string>();
  segments.forEach((s, i) => {
    if (alone[i]) flagged.add(s.id);
    const next = segments[i + 1];
    // A split instruction: neither turn matches alone, together they do. A turn that matches alone
    // does not taint its innocent neighbour.
    if (next && !alone[i] && !alone[i + 1] && looksLikeInjection(`${s.text} ${next.text}`)) {
      flagged.add(s.id);
      flagged.add(next.id);
    }
  });
  return segments.filter((s) => flagged.has(s.id)).map((s) => s.id);
}

const URL = /\b(?:https?:\/\/|www\.)[^\s<>"']{1,2000}/gi;
// eslint-disable-next-line no-control-regex -- removing control characters is the purpose of this pattern
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Free text written by a model (an issue summary, a next step) is redacted with the same rules as
 * transcripts, so a model that reconstructs or invents personal data cannot get it stored. URLs
 * are removed: nothing downstream should follow a link a model wrote.
 */
export function sanitizeFreeText(value: string, maxLength: number): string {
  const cleaned = value.replace(CONTROL, '').replace(URL, '[URL]').trim();
  const { text, spans } = redactWithSpans(cleaned);
  return truncateSafely(text, maxLength, spans);
}

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const PLACEHOLDER = /\[[A-Z_]{2,24}\]/g;

/** The longest prefix of whole grapheme clusters that fits in maxLength UTF-16 code units. */
export function sliceGraphemes(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let cut = 0;
  for (const g of segmenter.segment(text)) {
    if (g.index + g.segment.length > maxLength) break;
    cut = g.index + g.segment.length;
  }
  return text.slice(0, cut);
}

/**
 * Shortens text to at most maxLength UTF-16 code units, ending in "…". The cut is always at a
 * grapheme-cluster boundary, so no surrogate pair, combining sequence or emoji sequence is split
 * (E10), and never inside a placeholder such as "[PHONE]", whether the redactor generated it or it
 * was already in the text (E11).
 */
export function truncateSafely(text: string, maxLength: number, spans: ReadonlyArray<{ start: number; end: number }> = []): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return maxLength === 1 ? '…' : '';
  let cut = sliceGraphemes(text, maxLength - 1).length;
  const protectedRanges = [...spans, ...[...text.matchAll(PLACEHOLDER)].map((m) => ({ start: m.index, end: m.index + m[0].length }))];
  for (const r of protectedRanges) if (r.start < cut && cut < r.end) cut = r.start;
  return `${text.slice(0, cut).trimEnd()}…`;
}
