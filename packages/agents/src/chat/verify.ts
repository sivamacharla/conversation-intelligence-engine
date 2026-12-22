import { Fact, LIMITATIONS, TrendFact, type Claim, type VerifiedStatement } from '@cie/contracts';
import { comparable, renderStatement, scopeStatement, supportedClaims, verifyClaim, type ClaimProblem } from './statements';
import type { ToolResult } from './tools';

export const INSUFFICIENT_INTRO = 'There is not enough evidence to answer reliably.';
export const NO_RESULT_ANSWER = 'There is not enough evidence to answer: no tool returned data for this question.';
/** Fixed sentences that state nothing about the data. */
const FIXED = new Set<string>([INSUFFICIENT_INTRO, NO_RESULT_ANSWER, 'Examples:', ...Object.values(LIMITATIONS)]);

export type StatementProblem = 'unsupported_statement' | 'causal_claim' | 'missing_citation' | 'unknown_citation' | 'unsupported_number';

export interface AnswerCheck {
  ok: boolean;
  problems: Array<{ line: number; code: StatementProblem }>;
  /** Numbers in unsupported lines, as written. */
  unsupportedNumbers: string[];
  unknownCitations: string[];
}

const BRACKETED = /\[\s*([^\]\s][^\]]{0,20})\]/g;
const CAUSAL = /\b(because|caus(?:e|ed|es|ing)|due to|led to|leads to|results? (?:in|from)|driven by|thanks to|as a result|the reason)\b/i;
/** Digits of any script after NFKC folding, with sign, separators, decimals, exponent and percent. */
const NUMBER = /[-\u2212\u2013]?\p{Nd}[\p{Nd},.]*(?:e[+-]?\p{Nd}+)?\s?%?/giu;

/** Every true sentence the results support: the scope, each fact, trend, ranking, quote and pairwise comparison. */
function supportedLines(results: readonly ToolResult[]): Set<string> {
  const lines = new Set<string>();
  const add = (s: VerifiedStatement | null) => {
    if (s) lines.add(renderStatement(s));
  };
  for (const r of results) {
    add(scopeStatement(r));
    const claims: Claim[] = supportedClaims(r);
    for (const a of r.facts) for (const b of r.facts) if (comparable(a, b)) claims.push({ type: 'compare', result: r.id, a: a.id, b: b.id });
    for (const c of claims) {
      const v = verifyClaim(c, results);
      if (v.ok) add(v.statement);
    }
  }
  return lines;
}

/** Drops anything that is not a complete fact. A bare number with no subject or period supports nothing. */
const wellFormed = (r: ToolResult): ToolResult => ({
  ...r,
  scope: r.scope ?? null,
  facts: (r.facts ?? []).filter((f) => Fact.safeParse(f).success),
  trends: (r.trends ?? []).filter((t) => TrendFact.safeParse(t).success),
  evidence: r.evidence ?? [],
});

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Checks a finished answer against a closed world: each line must be, word for word, a sentence the
 * results support. Anything else is rejected whatever it says, so a true number about the wrong
 * product, a changed sign or unit, a number in words, a cause, an unknown citation or a missing one
 * cannot get through (M301-M310). The problem codes explain a rejection; they do not decide it.
 */
export function checkAnswer(answer: string, rawResults: readonly ToolResult[]): AnswerCheck {
  const results = rawResults.map(wellFormed);
  const supported = supportedLines(results);
  const known = new Set(results.flatMap((r) => [r.id, ...r.evidence.map((e) => e.id)]));
  const problems: AnswerCheck['problems'] = [];
  const unsupportedNumbers: string[] = [];
  const unknownCitations: string[] = [];
  const lines = answer.split('\n').map(squash).filter(Boolean);
  lines.forEach((line, i) => {
    if (supported.has(line) || FIXED.has(line)) return;
    const folded = line.normalize('NFKC');
    const citations = [...folded.matchAll(BRACKETED)].map((m) => m[1]!.trim());
    const unknown = citations.filter((c) => !known.has(c));
    const numbers = [...folded.replace(BRACKETED, ' ').matchAll(NUMBER)].map((m) => m[0].trim());
    unknownCitations.push(...unknown);
    unsupportedNumbers.push(...numbers);
    if (unknown.length) problems.push({ line: i, code: 'unknown_citation' });
    if (!citations.length) problems.push({ line: i, code: 'missing_citation' });
    if (CAUSAL.test(folded)) problems.push({ line: i, code: 'causal_claim' });
    if (numbers.length) problems.push({ line: i, code: 'unsupported_number' });
    problems.push({ line: i, code: 'unsupported_statement' });
  });
  return { ok: lines.length > 0 && problems.length === 0, problems, unsupportedNumbers, unknownCitations };
}

export interface ClaimCheck {
  statements: VerifiedStatement[];
  problems: Array<{ index: number; code: ClaimProblem }>;
}

/** Verifies a model's claims one by one. Repeats are dropped; unsupported claims are reported. */
export function verifyClaims(claims: readonly Claim[], results: readonly ToolResult[]): ClaimCheck {
  const statements: VerifiedStatement[] = [];
  const problems: ClaimCheck['problems'] = [];
  const seen = new Set<string>();
  claims.forEach((claim, index) => {
    const v = verifyClaim(claim, results);
    if (!v.ok) return void problems.push({ index, code: v.code });
    const line = renderStatement(v.statement);
    if (seen.has(line)) return;
    seen.add(line);
    statements.push(v.statement);
  });
  return { statements, problems };
}
