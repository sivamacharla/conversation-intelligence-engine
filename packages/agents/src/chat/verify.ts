import type { ToolResult } from './tools';

const NUMBER = /(?<![\w.])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s?(%)?/g;
const CITATION = /\[(r\d{1,2}|e\d{1,3})\]/g;

function allowedNumbers(results: ToolResult[]): Set<string> {
  const allowed = new Set<string>();
  const add = (s: string) => allowed.add(s.replace(/,/g, ''));
  for (const r of results) {
    for (const f of r.facts) {
      if (f.kind === 'count') add(String(f.value));
      else {
        const pct = f.value * 100;
        for (const digits of [0, 1]) add(`${pct.toFixed(digits)}%`);
        add(`${Math.round(pct)}%`);
      }
    }
    // Small ordinals and list positions ("top 3", "2 topics") are allowed when they are result counts.
    add(String(r.evidence.length));
  }
  return allowed;
}

export interface AnswerCheck {
  ok: boolean;
  unsupportedNumbers: string[];
  unknownCitations: string[];
}

/**
 * An answer may only state numbers the tools returned (counts, and rates as percentages with 0 or 1
 * decimals) and may only cite results and evidence that exist. Anything else is treated as a
 * fabricated statistic or citation and the answer is not shown.
 */
export function checkAnswer(answer: string, results: ToolResult[]): AnswerCheck {
  const allowed = allowedNumbers(results);
  const citations = new Set([...results.map((r) => r.id), ...results.flatMap((r) => r.evidence.map((e) => e.id))]);
  const withoutCitations = answer.replace(CITATION, ' ');
  const unsupportedNumbers: string[] = [];
  for (const m of withoutCitations.matchAll(NUMBER)) {
    const whole = m[1]!.replace(/,/g, '');
    const token = `${whole}${m[2] !== undefined ? `.${m[2]}` : ''}${m[3] ?? ''}`;
    if (!allowed.has(token)) unsupportedNumbers.push(token);
  }
  const unknownCitations = [...answer.matchAll(CITATION)].map((m) => m[1]!).filter((c) => !citations.has(c));
  return { ok: unsupportedNumbers.length === 0 && unknownCitations.length === 0, unsupportedNumbers, unknownCitations };
}
