/**
 * Pattern-based redaction of common identifiers. It runs before anything is stored, logged or sent
 * to a model provider. Known gaps (names, street addresses, identifiers spoken in unusual ways,
 * non-US formats) are listed in docs/SECURITY.md.
 *
 * Matching runs on a length-preserving *folded* copy of the text (full-width and other decimal
 * digits become ASCII digits; Unicode dashes, minus signs and spaces become "-" and " "; full-width
 * ASCII becomes ASCII), so "４１５‑５５５‑０１３４" is found like "415-555-0134". The stored text keeps
 * its original characters everywhere except inside a mask.
 */
export const REDACTION_VERSION = 'redact-v2';

export const REDACTION_TYPES = [
  'EMAIL',
  'CARD',
  'SSN',
  'DOB',
  'PHONE',
  'IP',
  'ACCOUNT',
  'SPOKEN_NUMBER',
  'NUMBER',
] as const;
export type RedactionType = (typeof REDACTION_TYPES)[number];
export type RedactionCounts = Partial<Record<RedactionType, number>>;

/** A mask the redactor generated: `text.slice(start, end)` is the placeholder, e.g. "[PHONE]". */
export interface RedactionSpan {
  type: RedactionType;
  start: number;
  end: number;
}

export interface RedactionResult {
  text: string;
  counts: RedactionCounts;
}

export interface RedactionWithSpans extends RedactionResult {
  /**
   * Every mask this call generated, in order. Placeholder-shaped text that was already in the input
   * (a customer typing "[SSN]") is kept as written and is *not* a span (PD5).
   */
  spans: RedactionSpan[];
}

interface Rule {
  type: RedactionType;
  pattern: RegExp;
  /**
   * How many leading characters of the match to keep (e.g. the "date of birth is " label), or null
   * to keep the whole match (e.g. a digit run that fails the Luhn check). Default 0: mask it all.
   */
  keep?: (match: string, groups: string[]) => number | null;
}

export function luhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

// ---------------------------------------------------------------------------------------------
// Length-preserving fold (one UTF-16 code unit in, one out).

const FOLD = new Map<number, number>();
(() => {
  // Every BMP decimal digit (\p{Nd}) maps to its ASCII digit. Unicode encodes each set of decimal
  // digits as a contiguous 0-9 run, so a digit's value is its distance from the start of its run.
  const nd = /^\p{Nd}$/u;
  let runStart = -1;
  for (let cp = 0x80; cp <= 0xffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) {
      runStart = -1;
      continue;
    }
    if (nd.test(String.fromCharCode(cp))) {
      if (runStart < 0) runStart = cp;
      FOLD.set(cp, 0x30 + ((cp - runStart) % 10));
    } else {
      runStart = -1;
    }
  }
  // Full-width ASCII (U+FF01-U+FF5E) and the ideographic space.
  for (let cp = 0xff01; cp <= 0xff5e; cp++) FOLD.set(cp, cp - 0xff01 + 0x21);
  FOLD.set(0x3000, 0x20);
  // Dashes, hyphens and minus signs.
  for (const cp of [0x00ad, 0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2043, 0x2212, 0xfe58, 0xfe63]) FOLD.set(cp, 0x2d);
  // Space separators other than U+0020.
  for (const cp of [0x00a0, 0x1680, 0x202f, 0x205f]) FOLD.set(cp, 0x20);
  for (let cp = 0x2000; cp <= 0x200a; cp++) FOLD.set(cp, 0x20);
})();

/** The text the patterns run on. Same length as `input`, so match offsets apply to both. */
export function foldForMatching(input: string): string {
  // eslint-disable-next-line no-control-regex
  if (!/[^\u0000-\u007f]/.test(input)) return input; // Pure ASCII (the common case): nothing to fold.
  let out = '';
  let changed = false;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const folded = code < 0x80 ? undefined : FOLD.get(code);
    if (folded !== undefined) {
      out += String.fromCharCode(folded);
      changed = true;
    } else {
      out += input[i];
    }
  }
  return changed ? out : input;
}

/** Invisible format characters dropped from the matching view, so they cannot split a number (Phase B). */
const INVISIBLE = new Set([0x00ad, 0x034f, 0x061c, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff]);
const ND = /^\p{Nd}$/u;
const astralDigitCache = new Map<number, number | null>();

/** ASCII value of a supplementary-plane decimal digit (mathematical, segmented, historic scripts), or null. */
function astralDigit(cp: number): number | null {
  const cached = astralDigitCache.get(cp);
  if (cached !== undefined) return cached;
  let value: number | null = null;
  if (ND.test(String.fromCodePoint(cp))) {
    // Each set of decimal digits is a contiguous 0-9 run, and adjacent sets (such as the five
    // mathematical digit styles) each start at their own 0, so the value is the offset modulo 10
    // from the first digit of the contiguous run.
    let start = cp;
    while (start > 0x10000 && ND.test(String.fromCodePoint(start - 1))) start--;
    value = 0x30 + ((cp - start) % 10);
  }
  astralDigitCache.set(cp, value);
  return value;
}

export interface FoldedText {
  /** The view the patterns run on. */
  folded: string;
  /** `map[i]` is the offset in the input of folded character i; `map[folded.length]` is the input length. Null when folded === input. */
  map: number[] | null;
}

/**
 * Like foldForMatching, but also folds supplementary-plane digits (two UTF-16 units become one
 * ASCII digit) and drops invisible format characters (zero-width joiners, word joiners, soft
 * hyphens), keeping a map back to input offsets (N07).
 */
export function foldWithMap(input: string): FoldedText {
  // eslint-disable-next-line no-control-regex
  if (!/[^\u0000-\u007f]/.test(input)) return { folded: input, map: null };
  let folded = '';
  const map: number[] = [];
  let changed = false;
  for (let i = 0; i < input.length; ) {
    const cp = input.codePointAt(i)!;
    const width = cp > 0xffff ? 2 : 1;
    if (INVISIBLE.has(cp)) {
      changed = true;
    } else if (width === 2) {
      const digit = astralDigit(cp);
      if (digit !== null) {
        folded += String.fromCharCode(digit);
        map.push(i);
        changed = true;
      } else {
        folded += input.slice(i, i + 2);
        map.push(i, i + 1);
      }
    } else {
      const f = cp < 0x80 ? undefined : FOLD.get(cp);
      folded += f === undefined ? input[i] : String.fromCharCode(f);
      if (f !== undefined) changed = true;
      map.push(i);
    }
    i += width;
  }
  map.push(input.length);
  return changed ? { folded, map } : { folded: input, map: null };
}

// ---------------------------------------------------------------------------------------------
// Patterns (run on folded text).

const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE = `(?:\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}\\s+${MONTH}\\s+\\d{4})`;
const DIGIT_WORD = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)';
/**
 * A separator inside a number: up to three spaces, a "." or "-" with optional spaces around it, or a
 * line break (a number wrapped onto the next line). Repeated spaces and dots are N04-N06.
 */
const SEP = '(?:[ ]{1,3}|[ ]*[.-][ ]*|[ ]*\\n[ ]*)';

const RULES: readonly Rule[] = [
  // Letters and digits of any script, so internationalised addresses are caught too (Phase B).
  // Every quantifier is bounded (RFC 5321 lengths): an unbounded run before "@" made redaction
  // quadratic on long words without an "@" (Phase B performance defect).
  {
    type: 'EMAIL',
    pattern: /[\p{L}\p{N}\p{M}._%+-]{1,64}@(?:[\p{L}\p{N}\p{M}-]{1,63}\.){1,8}[\p{L}\p{M}]{2,24}(?![\p{L}\p{N}\p{M}])/gu,
  },
  {
    type: 'CARD',
    pattern: new RegExp(`(?<![\\d.])\\d(?:${SEP}?\\d){12,18}(?![\\d])`, 'g'),
    keep: (match) => (luhnValid(match.replace(/\D/g, '')) ? 0 : null),
  },
  { type: 'SSN', pattern: /(?<!\d)\d{3}(?:[ ]{1,3}|[ ]*-[ ]*|[ ]*\n[ ]*)\d{2}(?:[ ]{1,3}|[ ]*-[ ]*|[ ]*\n[ ]*)\d{4}(?!\d)/g },
  {
    type: 'DOB',
    pattern: new RegExp(
      `\\b(date of birth|d\\.?o\\.?b\\.?|born on|birthday is|birth date)(\\s{0,5}(?:is|was|:)?\\s{0,5})${DATE}`,
      'gi',
    ),
    keep: (_match, [label = '', sep = '']) => label.length + sep.length,
  },
  {
    type: 'PHONE',
    pattern: new RegExp(`(?<![\\w+])(?:\\+?1${SEP}?)?(?:\\(\\d{3}\\)${SEP}?|\\d{3}${SEP}?)\\d{3}${SEP}?\\d{4}(?!\\d)`, 'g'),
  },
  {
    type: 'IP',
    pattern: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g,
  },
  {
    type: 'ACCOUNT',
    pattern: /\b(account|acct|member|policy|customer)(\s{0,5}(?:number|no\.?|num|#|id)?\s{0,5}(?:is|:|#)?\s{0,5})([A-Za-z0-9-]{6,24})\b/gi,
    keep: (_match, [label = '', sep = '', value = '']) => (value.replace(/\D/g, '').length >= 4 ? label.length + sep.length : null),
  },
  { type: 'SPOKEN_NUMBER', pattern: new RegExp(`\\b(?:${DIGIT_WORD}[\\s,-]+){6,}${DIGIT_WORD}\\b`, 'gi') },
  { type: 'NUMBER', pattern: /(?<!\d)\d{9,}(?!\d)/g },
];

// Masks are written as Unicode noncharacters while the rules run (normalizeText removes these from
// input), so later rules never match inside an earlier mask and spans can be computed exactly.
const MARK_START = '\uFDD0';
const MARK_END = '\uFDD1';
const MARK_DIGIT = 0xfde0; // U+FDE0..U+FDEF encode the mask's index in hex.
const MARKS = /\uFDD0([\uFDE0-\uFDEF]+)\uFDD1/g;

function encodeMark(index: number): string {
  let digits = '';
  for (const h of index.toString(16)) digits += String.fromCharCode(MARK_DIGIT + Number.parseInt(h, 16));
  return `${MARK_START}${digits}${MARK_END}`;
}

function decodeMark(digits: string): number {
  let hex = '';
  for (const ch of digits) hex += (ch.charCodeAt(0) - MARK_DIGIT).toString(16);
  return Number.parseInt(hex, 16);
}

/** Redacts `input` and reports where each generated mask is in the result. */
export function redactWithSpans(input: string): RedactionWithSpans {
  // Noncharacters are not valid in interchange; any already present are replaced (same length) so
  // they can never be mistaken for a mask.
  let text = /[\uFDD0-\uFDEF]/.test(input) ? input.replace(/[\uFDD0-\uFDEF]/g, '\uFFFD') : input;
  const types: RedactionType[] = [];
  for (const rule of RULES) {
    // Match on the folded view, replace in the original text through the offset map.
    const { folded, map } = foldWithMap(text);
    const at = (i: number) => (map ? map[i]! : i);
    let out = '';
    let last = 0;
    let changed = false;
    for (const m of folded.matchAll(rule.pattern)) {
      const match = m[0];
      const start = m.index;
      const groups = m.slice(1).map((g) => (typeof g === 'string' ? g : ''));
      const keep = rule.keep ? rule.keep(match, groups) : 0;
      if (keep === null) continue;
      const mark = encodeMark(types.push(rule.type) - 1);
      out += text.slice(last, at(start + keep)) + mark;
      last = at(start + match.length);
      changed = true;
    }
    if (changed) text = out + text.slice(last);
  }

  const counts: RedactionCounts = {};
  const spans: RedactionSpan[] = [];
  if (!types.length) return { text, counts, spans };
  let result = '';
  let last = 0;
  for (const m of text.matchAll(MARKS)) {
    const type = types[decodeMark(m[1]!)];
    result += text.slice(last, m.index);
    last = m.index + m[0].length;
    if (type === undefined) continue;
    const start = result.length;
    result += `[${type}]`;
    spans.push({ type, start, end: result.length });
    counts[type] = (counts[type] ?? 0) + 1;
  }
  result += text.slice(last);
  return { text: result, counts, spans };
}

export function redactText(input: string): RedactionResult {
  const { text, counts } = redactWithSpans(input);
  return { text, counts };
}

export function mergeCounts(target: RedactionCounts, source: RedactionCounts): RedactionCounts {
  for (const [key, value] of Object.entries(source) as [RedactionType, number][]) {
    target[key] = (target[key] ?? 0) + value;
  }
  return target;
}

/** Convenience scrubber for logs and other free text. */
export function scrubPii(input: string): string {
  return redactText(input).text;
}
