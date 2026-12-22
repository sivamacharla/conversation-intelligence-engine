import { isSpeakerLabel } from './speakers';
import { normalizeText } from './text';

export interface RawTurn {
  speakerLabel: string | null;
  text: string;
  startMs: number | null;
  endMs: number | null;
  /** Set when the line had a `[..]` timestamp that is not a valid time (D13); startMs is then null. */
  invalidTimestamp?: boolean;
}

/** Longest time offset accepted inside a conversation (same bound as segments[].start_ms). */
export const MAX_OFFSET_MS = 86_400_000;

// Optional [mm:ss] or [h:mm:ss] timestamp, then `Label:`.
const LINE = /^\s*(?:\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]\s*)?([A-Za-z][A-Za-z0-9 .'-]{0,30}?)\s*:\s?(.*)$/;

/**
 * `[mm:ss]` (minutes may exceed 59 for long calls) or `[h:mm:ss]`. Seconds, and minutes in the
 * three-part form, must be 0-59, and the total at most 24 h; anything else is not a time (D13).
 */
function toMs(a: string | undefined, b: string | undefined, c: string | undefined): number | null | 'invalid' {
  if (a === undefined || b === undefined) return null;
  const [h, m, s] = c === undefined ? [0, Number(a), Number(b)] : [Number(a), Number(b), Number(c)];
  if (s > 59 || (c !== undefined && m > 59)) return 'invalid';
  const ms = ((h * 60 + m) * 60 + s) * 1000;
  return ms > MAX_OFFSET_MS ? 'invalid' : ms;
}

/**
 * Splits speaker-tagged text ("Agent: ...\nCustomer: ...") into turns. A line that does not start
 * with a recognised speaker label continues the previous turn. Text before the first label (or a
 * transcript with no labels at all) becomes a turn with an unknown speaker.
 */
export function parseTranscriptText(text: string): RawTurn[] {
  const turns: RawTurn[] = [];
  for (const line of normalizeText(text).split('\n')) {
    const m = LINE.exec(line);
    const label = m?.[4];
    if (m && label !== undefined && isSpeakerLabel(label)) {
      const ms = toMs(m[1], m[2], m[3]);
      turns.push({
        speakerLabel: label.trim(),
        text: m[5] ?? '',
        startMs: ms === 'invalid' ? null : ms,
        endMs: null,
        ...(ms === 'invalid' ? { invalidTimestamp: true } : {}),
      });
      continue;
    }
    const last = turns.at(-1);
    if (last) last.text += `\n${line}`;
    else turns.push({ speakerLabel: null, text: line, startMs: null, endMs: null });
  }
  return turns.filter((turn) => turn.text.trim().length > 0);
}
