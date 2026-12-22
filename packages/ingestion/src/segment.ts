import type { SpeakerRole } from '@cie/contracts';
import { maskAcrossTurns, speakerIdentity } from './cross-turn';
import { mergeCounts, redactWithSpans, type RedactionCounts, type RedactionSpan } from './redact';
import { isSpeakerRole, normalizeSpeaker } from './speakers';
import { normalizeText } from './text';
import type { RawTurn } from './transcript';

export interface PreparedSegment {
  index: number;
  speaker: SpeakerRole;
  speakerLabel: string | null;
  /** Redacted text. Equals `transcriptText.slice(charStart, charEnd)`. */
  text: string;
  charStart: number;
  charEnd: number;
  startMs: number | null;
  endMs: number | null;
  /** Masks the redactor generated in this segment, as offsets into `text` (UTF-16 code units). */
  redactions: RedactionSpan[];
}

export interface SegmentationResult {
  segments: PreparedSegment[];
  /** Redacted segments joined with "\n". Offsets are UTF-16 code units. */
  transcriptText: string;
  redactionCounts: RedactionCounts;
}

export const SEGMENT_JOINER = '\n';

export interface Piece {
  text: string;
  /** Offset of `text` in the input. */
  start: number;
}

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Moves a proposed cut so that it never separates the parts of one user-perceived character
 * (surrogate pairs, emoji ZWJ sequences, flags, combining marks) and never falls inside a mask.
 * `from` is the start of the current piece (always a boundary).
 */
function safeCut(text: string, from: number, cut: number, max: number, spans: readonly RedactionSpan[]): number {
  let best = cut;
  // Last grapheme boundary at or before the cut (and the first one after it, as a fallback).
  let before = from;
  let after = text.length;
  const windowEnd = Math.min(text.length, cut + 64);
  for (const { index } of graphemes.segment(text.slice(from, windowEnd))) {
    const at = from + index;
    if (at <= cut) before = at;
    else {
      after = at;
      break;
    }
  }
  if (before === cut) best = cut;
  else if (before > from) best = before;
  // One "character" longer than the whole window (e.g. thousands of combining marks): take the end
  // of it if that is not unreasonably long, else fall back to a code point boundary.
  else if (after - from <= max * 2) best = after;
  else best = isHighSurrogate(text.charCodeAt(cut - 1)) ? cut - 1 : cut;

  for (const span of spans) {
    if (span.start < best && best < span.end) best = span.start > from ? span.start : span.end;
  }
  return best;
}

/**
 * Splits text longer than `max` at a sentence end, else at a space, else hard, and reports each
 * piece's offset. Cuts are moved to grapheme boundaries and out of masks (see safeCut), so a piece
 * can be slightly shorter, or in rare cases longer, than `max`.
 */
export function splitPieces(text: string, max: number, spans: readonly RedactionSpan[] = []): Piece[] {
  const pieces: Piece[] = [];
  let pos = 0;
  const skipSpace = () => {
    while (pos < text.length && isSpace(text[pos])) pos++;
  };
  const push = (start: number, end: number) => {
    let e = end;
    while (e > start && isSpace(text[e - 1])) e--;
    if (e > start) pieces.push({ text: text.slice(start, e), start });
  };
  skipSpace();
  while (text.length - pos > max) {
    const window = text.slice(pos, pos + max);
    let cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '));
    if (cut >= max * 0.5) {
      cut += 1;
    } else {
      const space = window.lastIndexOf(' ');
      cut = space >= max * 0.5 ? space : max;
    }
    let end = safeCut(text, pos, pos + cut, max, spans);
    if (end <= pos) end = pos + max; // Never stall.
    push(pos, end);
    pos = end;
    skipSpace();
  }
  push(pos, text.length);
  return pieces;
}

/** Splits text longer than `max` at a sentence end, else at a space, else hard. */
export function splitLong(text: string, max: number): string[] {
  return splitPieces(text, max).map((p) => p.text);
}

/** Redacts each turn, splits long turns, and assigns stable indexes and offsets. */
export function buildSegments(turns: readonly RawTurn[], maxSegmentChars: number): SegmentationResult {
  const segments: PreparedSegment[] = [];
  const redactionCounts: RedactionCounts = {};
  let cursor = 0;
  // Redact every turn first, then mask identifiers a speaker split across turns (L1).
  const prepared = turns
    .map((turn) => ({ turn, normalized: normalizeText(turn.text), speaker: normalizeSpeaker(turn.speakerLabel) }))
    .filter((t) => t.normalized)
    .map((t) => {
      const redacted = redactWithSpans(t.normalized);
      return { ...t, redacted: { speaker: speakerIdentity(t.speaker.role, t.speaker.label), text: redacted.text, spans: redacted.spans, counts: redacted.counts } };
    });
  maskAcrossTurns(prepared.map((t) => t.redacted));
  for (const { turn, redacted, speaker } of prepared) {
    mergeCounts(redactionCounts, redacted.counts);
    const { role, label } = speaker;
    const pieces = splitPieces(redacted.text, maxSegmentChars, redacted.spans);
    pieces.forEach((piece, i) => {
      if (segments.length > 0) cursor += SEGMENT_JOINER.length;
      const end = piece.start + piece.text.length;
      segments.push({
        index: segments.length,
        // Strict role validation: anything that is not one of the four roles is stored as unknown.
        speaker: isSpeakerRole(role) ? role : 'unknown',
        speakerLabel: label,
        text: piece.text,
        charStart: cursor,
        charEnd: cursor + piece.text.length,
        startMs: i === 0 ? turn.startMs : null,
        endMs: i === pieces.length - 1 ? turn.endMs : null,
        redactions: redacted.spans
          .filter((s) => s.start >= piece.start && s.end <= end)
          .map((s) => ({ type: s.type, start: s.start - piece.start, end: s.end - piece.start })),
      });
      cursor += piece.text.length;
    });
  }
  return { segments, transcriptText: segments.map((s) => s.text).join(SEGMENT_JOINER), redactionCounts };
}
