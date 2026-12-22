import { foldWithMap, luhnValid, type RedactionCounts, type RedactionSpan, type RedactionType } from './redact';

/** One speaker turn after per-turn redaction. `speaker` identifies who spoke (see speakerIdentity). */
export interface RedactedTurn {
  speaker: string;
  text: string;
  spans: RedactionSpan[];
  counts: RedactionCounts;
}

/**
 * Who spoke, for joining a number across turns (N01). Aliases of a recognised role ("Customer",
 * "Caller", "Client") are one person in a two-party call, so the role is the identity. Numbered
 * speakers ("Speaker 1", "Speaker 2") stay distinct people. Anything else is "unknown".
 */
export function speakerIdentity(role: string, label: string | null): string {
  if (role !== 'unknown') return role;
  return label ?? 'unknown';
}

// --- Patterns, run on the folded view (ASCII digits and separators) -------------------------

/** A digit run: digits with single separators (up to three spaces, or a "." / "-"). */
const RUN = '\\d(?:(?:[ ]{1,3}|[ ]?[.-][ ]?)?\\d)*';
const TAIL = new RegExp(`(?<![\\p{L}\\p{N}])(${RUN})[ .,!?]*$`, 'u');
const WHOLE = new RegExp(`^[ ]*(${RUN})[ .,!?]*$`, 'u');
/**
 * The start of a turn that continues a number, optionally after a continuation phrase such as
 * "the remaining digits are", "rest is" or "and then" (N08).
 */
const CONTINUATION =
  "(?:(?:and|so|ok|okay|yes|yeah)[ ,]+)?(?:(?:the )?(?:remaining|rest|last|next|final|other|second)(?:[ ](?:of )?(?:the )?(?:digits?|numbers?|part|half|four|card|card number|one))?(?:[ ](?:is|are|was|were|would be|should be))?|(?:and )?then|followed by|after that|continuing|it continues)";
const HEAD = new RegExp(`^[ ]*(?:${CONTINUATION}[ ,:]+)?(${RUN})(?![\\p{L}\\p{N}])`, 'iu');
const HEAD_CUED = new RegExp(`^[ ]*${CONTINUATION}[ ,:]+`, 'iu');

/**
 * Turns that keep a dictation going without starting a new topic ("ok", "go on", "and the rest?").
 * Anything else between two pieces ends the chain (N03): an answer to a different question is a
 * different number.
 */
const ACK =
  /^(?:(?:ok(?:ay)?|k|mhm|mm[- ]?hmm|uh[- ]?huh|yes|yeah|yep|yup|right|sure|got it|go on|go ahead|continue|keep going|and(?: then)?|then|next|(?:and )?(?:the )?rest(?: of it)?|what'?s next|all ?right|alright|thanks|thank you|great|perfect|one moment|hold on|sorry|say again|repeat that|please)[ ,.!?]*){1,4}$/i;

/** Words that show a sensitive number is being given; required when a phone or SSN is split irregularly. */
const CUE = /\b(?:card|credit|debit|visa|mastercard|amex|number|digits?|phone|cell|mobile|call(?:back)? me|reach me|text me|ssn|social|security|account|remaining|rest)\b/i;

const MAX_PIECES = 8;
const MAX_DIGITS = 19;
/** Acknowledgement turns allowed between two pieces. */
const MAX_ACK_GAP = 2;

interface Piece {
  turn: number;
  start: number;
  end: number;
  digits: string;
  /** Separator-free groups as spoken, for checking 3-3-4 / 3-2-4 shapes. */
  groups: string;
}

interface TurnView {
  folded: string;
  map: number[] | null;
  tail: Piece | null;
  head: Piece | null;
  whole: boolean;
  ack: boolean;
  cue: boolean;
  /** The head followed a continuation phrase ("the remaining digits are ..."). */
  cuedHead: boolean;
}

function piece(turn: number, view: { folded: string; map: number[] | null }, start: number, run: string): Piece {
  const at = (i: number) => (view.map ? view.map[i]! : i);
  return { turn, start: at(start), end: at(start + run.length), digits: run.replace(/\D/g, ''), groups: run.replace(/[ .-]+/g, ' ') };
}

function viewOf(turn: RedactedTurn, index: number): TurnView {
  const { folded, map } = foldWithMap(turn.text);
  const base = { folded, map };
  const wholeMatch = WHOLE.exec(folded);
  const tailMatch = TAIL.exec(folded);
  const headMatch = HEAD.exec(folded);
  const tail = tailMatch?.[1] ? piece(index, base, tailMatch.index + tailMatch[0].indexOf(tailMatch[1]), tailMatch[1]) : null;
  const head = headMatch?.[1] ? piece(index, base, headMatch[0].length - headMatch[1].length, headMatch[1]) : null;
  return {
    folded,
    map,
    tail,
    head,
    whole: wholeMatch !== null,
    ack: !wholeMatch && ACK.test(folded.trim()),
    cue: CUE.test(folded),
    cuedHead: head !== null && HEAD_CUED.test(folded),
  };
}

const nanp = (d: string) => /^[2-9]\d{2}[2-9]\d{6}$/.test(d);
const validSsn = (d: string) => /^(?!000|666|9)\d{3}(?!00)\d{2}(?!0000)\d{4}$/.test(d);

/**
 * What the joined pieces form, if anything. A card is any Luhn-valid 13-19 digit run. A phone
 * number (NANP) or SSN in its usual grouping (3-3-4, 3-2-4) needs nothing else; split at other
 * positions ("2025" + "550100", N02) it needs a cue word nearby, because many ordinary numbers have
 * 9 or 10 digits.
 */
function classify(pieces: Piece[], cued: boolean): RedactionType | null {
  const digits = pieces.map((p) => p.digits).join('');
  if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return 'CARD';
  const spaced = pieces.map((p) => p.groups).join(' ');
  const phone = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (phone.length === 10 && nanp(phone)) {
    if (/^(?:1 )?\d{3} \d{3} \d{4}$/.test(spaced) || cued) return 'PHONE';
  }
  if (digits.length === 9 && validSsn(digits)) {
    if (/^\d{3} \d{2} \d{4}$/.test(spaced) || cued) return 'SSN';
  }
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

/**
 * Masks identifiers split across turns (L1), so they cannot be reassembled from the stored text,
 * without joining numbers that belong to different contexts (N03).
 *
 * A chain starts at a digit run that ends a turn. It continues with the next turn (any speaker: an
 * agent reading part back), or with a later turn of the same speaker if only acknowledgements
 * ("ok", "go on", at most two) come in between. A continuing turn contributes its leading digit run,
 * also after a phrase like "the remaining digits are" (N08); if it is only digits the chain may go
 * on. Chains are bounded (8 pieces, 19 digits), so the pass is linear in the number of turns.
 * Every piece of a chain that forms an identifier is masked in its own turn with its own span;
 * speakers and offsets are unchanged.
 */
export function maskAcrossTurns(turns: RedactedTurn[]): void {
  const views: TurnView[] = turns.map(viewOf);
  const refresh = (i: number) => {
    views[i] = viewOf(turns[i]!, i);
  };

  for (let a = 0; a < turns.length; a++) {
    const first = views[a]!.tail;
    if (!first) continue;
    const chain: Piece[] = [first];
    let digits = first.digits.length;
    let cued = views[a]!.cue || (a > 0 && views[a - 1]!.cue);
    let prev = a;
    let acks = 0;
    for (let k = a + 1; k < turns.length && chain.length < MAX_PIECES && digits < MAX_DIGITS; k++) {
      const view = views[k]!;
      const adjacent = k === prev + 1;
      const sameSpeaker = turns[k]!.speaker === turns[prev]!.speaker;
      if (view.head && (adjacent || sameSpeaker)) {
        chain.push(view.head);
        digits += view.head.digits.length;
        cued ||= view.cuedHead || view.cue;
        prev = k;
        acks = 0;
        if (!view.whole) break;
        continue;
      }
      if (view.ack && acks < MAX_ACK_GAP) {
        acks++;
        cued ||= view.cue;
        continue;
      }
      break;
    }
    if (chain.length < 2) continue;
    // Prefer the longest chain that forms an identifier.
    for (let n = chain.length; n >= 2; n--) {
      const candidate = chain.slice(0, n);
      if (candidate.reduce((sum, p) => sum + p.digits.length, 0) > MAX_DIGITS) continue;
      const type = classify(candidate, cued);
      if (!type) continue;
      // Mask from the last piece backwards so earlier offsets in the same turn stay valid.
      for (const p of [...candidate].sort((x, y) => y.turn - x.turn || y.start - x.start)) mask(turns[p.turn]!, p.start, p.end, type);
      for (const t of new Set(candidate.map((p) => p.turn))) refresh(t);
      break;
    }
  }
}
