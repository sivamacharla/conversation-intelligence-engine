import { readFileSync } from 'node:fs';
import { checkAnswer, renderAnswer, supportedClaims, verifyClaims, type ToolResult } from '@cie/agents';
import { compareRates, holmAdjust, wilson, type Fact, type TrendFact } from '@cie/contracts';
import { z } from 'zod';

const ClaimCase = z.object({ id: z.string().regex(/^claim-\d{3}$/), kind: z.string(), statement: z.string().min(1), supported: z.boolean() }).strict();

const WINDOW = { from: '2026-09-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
const BEFORE = { from: '2026-06-02T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' };
function fact(id: string, metric: Fact['metric'], dimension: Fact['subject']['dimension'], label: string, k: number, n: number, window = WINDOW): Fact {
  const r = wilson(k, n, 10);
  return { id, kind: 'rate', metric, subject: { dimension, key: label, label }, window, numerator: k, denominator: n, value: r.rate, low: r.low, high: r.high, sufficient: r.sufficient };
}
const trend = (id: string, label: string, now: number, before: number, verdict: TrendFact['verdict']): TrendFact => {
  const change = compareRates(wilson(now, 250, 10), wilson(before, 240, 10));
  return { id, current: fact('f1', 'topic_share', 'topic', label, now, 250), previous: fact('f2', 'topic_share', 'topic', label, before, 240, BEFORE), difference: change.difference, low: change.low, high: change.high, adjustedPValue: holmAdjust([change.pValue, 1])[0]!, verdict };
};
const quote = (id: string, n: number, text: string) => ({ id, conversationId: `c${n}`, externalId: `x-${n}`, segmentId: `s${n}`, segmentIndex: 0, quote: text });

/** The data every statement in claims-v1 is about. */
export const CLAIM_RESULTS: ToolResult[] = [
  {
    id: 'r1',
    tool: 'rate_by_group',
    args: { metric: 'unresolved_rate', dimension: 'product' },
    scope: { window: WINDOW, uploaded: 400, analysed: 250 },
    facts: [fact('f1', 'unresolved_rate', 'overall', 'All conversations', 129, 255), fact('f2', 'unresolved_rate', 'product', 'Mobile Plans', 45, 150), fact('f3', 'unresolved_rate', 'product', 'Home Internet', 80, 100), fact('f4', 'unresolved_rate', 'product', 'Smart Home', 4, 5)],
    trends: [],
    evidence: [quote('e1', 1, 'It is still not working.'), quote('e2', 2, 'Nobody called me back.')],
    insufficient: false,
  },
  { id: 'r2', tool: 'compare_windows', args: { days: 90 }, scope: { window: WINDOW, uploaded: 400, analysed: 250 }, facts: [], trends: [trend('t1', 'Billing dispute', 75, 25, 'rising'), trend('t2', 'Late fee', 12, 10, 'stable')], evidence: [], insufficient: false },
];

export interface ClaimsReport {
  /** Unsupported statements that were accepted. Must be 0. */
  falseAccepts: Array<{ id: string; kind: string }>;
  unsupported: number;
  /** Sentences the server writes from the facts, all of which must verify. */
  written: { total: number; rejected: number };
  /**
   * True statements in a model's own words. They are rejected too: the server does not judge
   * paraphrases, it writes the sentence itself. This is the price of never showing an unverified one.
   */
  truePara: { total: number; rejected: number };
}

export function runClaimsEval(path: string): ClaimsReport {
  const cases = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l) => ClaimCase.parse(JSON.parse(l)));
  const accepted = (s: string) => checkAnswer(s, CLAIM_RESULTS).ok;
  const written = verifyClaims(CLAIM_RESULTS.flatMap(supportedClaims), CLAIM_RESULTS).statements;
  const unsupported = cases.filter((c) => !c.supported);
  const para = cases.filter((c) => c.supported);
  return {
    falseAccepts: unsupported.filter((c) => accepted(c.statement)).map(({ id, kind }) => ({ id, kind })),
    unsupported: unsupported.length,
    written: { total: written.length, rejected: written.filter((s) => !accepted(renderAnswer([s]))).length },
    truePara: { total: para.length, rejected: para.filter((c) => !accepted(c.statement)).length },
  };
}
