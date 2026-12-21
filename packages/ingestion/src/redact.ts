/**
 * Pattern-based redaction of common identifiers. It runs before anything is stored, logged or sent
 * to a model provider. Known gaps (names, street addresses, identifiers spoken in unusual ways,
 * non-US formats) are listed in docs/SECURITY.md.
 */
export const REDACTION_VERSION = 'redact-v1';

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

export interface RedactionResult {
  text: string;
  counts: RedactionCounts;
}

interface Rule {
  type: RedactionType;
  pattern: RegExp;
  /** Return the replacement, or null to keep the match (e.g. a digit run that fails the Luhn check). */
  replace?: (match: string, groups: string[]) => string | null;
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

const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE = `(?:\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}\\s+${MONTH}\\s+\\d{4})`;
const DIGIT_WORD = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)';

const RULES: readonly Rule[] = [
  { type: 'EMAIL', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  {
    type: 'CARD',
    pattern: /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g,
    replace: (match) => (luhnValid(match.replace(/\D/g, '')) ? '[CARD]' : null),
  },
  { type: 'SSN', pattern: /(?<!\d)\d{3}[- ]\d{2}[- ]\d{4}(?!\d)/g },
  {
    type: 'DOB',
    pattern: new RegExp(
      `\\b(date of birth|d\\.?o\\.?b\\.?|born on|birthday is|birth date)(\\s*(?:is|was|:)?\\s*)${DATE}`,
      'gi',
    ),
    replace: (_match, [label = '', sep = '']) => `${label}${sep}[DOB]`,
  },
  { type: 'PHONE', pattern: /(?<![\w+])(?:\+?1[ .-]?)?(?:\(\d{3}\)\s?|\d{3}[ .-]?)\d{3}[ .-]?\d{4}(?!\d)/g },
  {
    type: 'IP',
    pattern: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g,
  },
  {
    type: 'ACCOUNT',
    pattern: /\b(account|acct|member|policy|customer)(\s*(?:number|no\.?|num|#|id)?\s*(?:is|:|#)?\s*)([A-Za-z0-9-]{6,24})\b/gi,
    replace: (_match, [label = '', sep = '', value = '']) =>
      value.replace(/\D/g, '').length >= 4 ? `${label}${sep}[ACCOUNT]` : null,
  },
  { type: 'SPOKEN_NUMBER', pattern: new RegExp(`\\b(?:${DIGIT_WORD}[\\s,-]+){6,}${DIGIT_WORD}\\b`, 'gi') },
  { type: 'NUMBER', pattern: /(?<!\d)\d{9,}(?!\d)/g },
];

export function redactText(input: string): RedactionResult {
  const counts: RedactionCounts = {};
  let text = input;
  for (const rule of RULES) {
    text = text.replace(rule.pattern, (...args: unknown[]) => {
      const match = args[0] as string;
      // Callback args: match, ...groups, offset, input. No rule uses named groups.
      const groups = args.slice(1, -2).map((g) => (typeof g === 'string' ? g : ''));
      const replacement = rule.replace ? rule.replace(match, groups) : `[${rule.type}]`;
      if (replacement === null) return match;
      counts[rule.type] = (counts[rule.type] ?? 0) + 1;
      return replacement;
    });
  }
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
