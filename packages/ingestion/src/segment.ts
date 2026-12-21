import type { SpeakerRole } from '@cie/contracts';
import { mergeCounts, redactText, type RedactionCounts } from './redact';
import { normalizeSpeaker } from './speakers';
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
}

export interface SegmentationResult {
  segments: PreparedSegment[];
  /** Redacted segments joined with "\n". Offsets are UTF-16 code units. */
  transcriptText: string;
  redactionCounts: RedactionCounts;
}

export const SEGMENT_JOINER = '\n';

/** Splits text longer than `max` at a sentence end, else at a space, else hard. */
export function splitLong(text: string, max: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '));
    if (cut >= max * 0.5) {
      cut += 1;
    } else {
      const space = window.lastIndexOf(' ');
      cut = space >= max * 0.5 ? space : max;
    }
    const piece = rest.slice(0, cut).trim();
    if (piece) pieces.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/** Redacts each turn, splits long turns, and assigns stable indexes and offsets. */
export function buildSegments(turns: readonly RawTurn[], maxSegmentChars: number): SegmentationResult {
  const segments: PreparedSegment[] = [];
  const redactionCounts: RedactionCounts = {};
  let cursor = 0;
  for (const turn of turns) {
    const normalized = normalizeText(turn.text);
    if (!normalized) continue;
    const redacted = redactText(normalized);
    mergeCounts(redactionCounts, redacted.counts);
    const { role, label } = normalizeSpeaker(turn.speakerLabel);
    const pieces = splitLong(redacted.text, maxSegmentChars);
    pieces.forEach((piece, i) => {
      if (segments.length > 0) cursor += SEGMENT_JOINER.length;
      segments.push({
        index: segments.length,
        speaker: role,
        speakerLabel: label,
        text: piece,
        charStart: cursor,
        charEnd: cursor + piece.length,
        startMs: i === 0 ? turn.startMs : null,
        endMs: i === pieces.length - 1 ? turn.endMs : null,
      });
      cursor += piece.length;
    });
  }
  return { segments, transcriptText: segments.map((s) => s.text).join(SEGMENT_JOINER), redactionCounts };
}
