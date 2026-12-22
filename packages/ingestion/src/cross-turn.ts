import { foldForMatching, luhnValid, type RedactionCounts, type RedactionSpan, type RedactionType } from './redact';

/** One speaker turn after per-turn redaction. `speaker` identifies who spoke (role and label). */
export interface RedactedTurn {
  speaker: string;
  text: string;
  spans: RedactionSpan[];
  counts: RedactionCounts;
}

interface Piece {
  turn: number;
  start: number;
  end: number;
}

// Run on folded text (ASCII digits and separators). A digit run may use single " ", "." or "-".
const RUN = '\\d(?:[ .-]?\\d)*';
const TAIL = new RegExp(`(?<![\\p{L}\\p{N}])(${RUN})[ .,!?]*$`, 'u');
const HEAD = new RegExp(`^[ ]*(${RUN})(?![\\p{L}\\p{N}])`, 'u');
const WHOLE = new RegExp(`^[ ]*(${RUN})[ .,!?]*$`, 'u');

/** What a sequence of digit runs spoken across turns adds up to, if it is an identifier. */
function classify(parts: string[]): RedactionType | null {
  const digits = parts.join('').replace(/\D/g, '');
  if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return 'CARD';
  const spaced = parts.join(' ');
  if (/^\d{3}[- ]\d{2}[- ]\d{4}$/.test(spaced)) return 'SSN';
  if (/^(?:1[ .-]?)?\d{3}[ .-]?\d{3}[ .-]?\d{4}$/.test(spaced)) return 'PHONE';
  return null;
}

function mask(turn: RedactedTurn, start: number, end: number, type: RedactionType): void {
  const placeholder = `[${type}]`;
  const delta = placeholder.length - (end - start);
  turn.text = turn.text.slice(0, start) + placeholder + turn.text.slice(end);
  turn.spans = turn.spans
    .map((s) => (s.start >= end ? { ...s, start: s.start + delta, end: s.end + delta } : s))
    .concat({ type, start, end: start + placeholder.length })
    .sort((a, b) => a.start - b.start);
  turn.counts[type] = (turn.counts[type] ?? 0) + 1;
}

/** Joins digit runs along one sequence of turns (indexes in order) and masks what forms an identifier. */
function maskAlong(turns: RedactedTurn[], indexes: readonly number[]): void {
  for (let p = 0; p < indexes.length - 1; p++) {
    const first = turns[indexes[p]!]!;
    const tail = TAIL.exec(foldForMatching(first.text));
    if (!tail?.[1]) continue;
    const tailStart = tail.index + tail[0].indexOf(tail[1]);
    const pieces: Piece[] = [{ turn: indexes[p]!, start: tailStart, end: tailStart + tail[1].length }];
    for (let q = p + 1; q < indexes.length; q++) {
      const folded = foldForMatching(turns[indexes[q]!]!.text);
      const whole = WHOLE.exec(folded);
      const run = whole ?? HEAD.exec(folded);
      if (!run?.[1]) break;
      const start = run[0].indexOf(run[1]);
      pieces.push({ turn: indexes[q]!, start, end: start + run[1].length });
      if (!whole) break;
    }
    // Prefer the longest chain that forms an identifier.
    for (let n = pieces.length; n >= 2; n--) {
      const chain = pieces.slice(0, n);
      const type = classify(chain.map((piece) => foldForMatching(turns[piece.turn]!.text.slice(piece.start, piece.end))));
      if (!type) continue;
      for (const piece of chain) mask(turns[piece.turn]!, piece.start, piece.end, type);
      break;
    }
  }
}

/**
 * Masks identifiers split across turns (L1), so they cannot be reassembled from the stored text.
 *
 * - Along each speaker's own turns: "Customer: the card is 4111 1111" ... "Agent: go on" ...
 *   "Customer: 1111 1111".
 * - Along adjacent turns of any speakers: "Customer: it starts 4111 1111 1111" / "Agent: 1111?".
 *
 * A digit run that ends a turn is joined with following turns that are only digits and with the
 * digit run that starts the next one. Only if the joined digits form a Luhn-valid card number
 * (13-19 digits), an SSN (3-2-4) or a US phone number (3-3-4) is every piece masked, in its own turn
 * (speaker attribution is unchanged) and with its own span. Numbers that merely meet at a turn
 * boundary are left alone.
 */
export function maskAcrossTurns(turns: RedactedTurn[]): void {
  const bySpeaker = new Map<string, number[]>();
  turns.forEach((turn, i) => bySpeaker.set(turn.speaker, [...(bySpeaker.get(turn.speaker) ?? []), i]));
  for (const indexes of bySpeaker.values()) maskAlong(turns, indexes);
  maskAlong(turns, turns.map((_, i) => i));
}
