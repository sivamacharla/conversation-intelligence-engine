import { ALPHA, compareRates, Fact, FACT_METRICS, LIMITATIONS, ResultScope, TrendFact, type Claim, type RateEstimate, type VerifiedStatement } from '@cie/contracts';
import type { EvidenceItem, ToolResult } from './tools';

/*
 * Every sentence of a chat answer is written here, from facts. The model picks claims by id; code
 * decides direction, order, significance, wording and citation. A claim that its facts do not
 * support has no sentence, so it cannot be shown.
 */

const int = (n: number) => n.toLocaleString('en-US');

/** Whole percent, without rounding a real value to 0% or 100%. */
export function percent(x: number): string {
  const p = x * 100;
  if (p > 0 && p < 1) return 'under 1%';
  if (p < 100 && p > 99) return 'over 99%';
  return `${Math.round(p)}%`;
}
const day = (iso: string) => iso.slice(0, 10);
/** Windows end just after their last instant, so the last day shown is the day before `to`. */
const lastDay = (iso: string) => day(new Date(Date.parse(iso) - 1).toISOString());
const subject = (f: Fact) => (f.subject.dimension === 'overall' ? 'All conversations' : f.subject.label);
const counts = (f: Fact) => `${int(f.numerator)} of ${int(f.denominator)} ${FACT_METRICS[f.metric].population}`;
const measured = (f: Fact) => `${percent(f.value!)} (${counts(f)}; 95% interval ${percent(f.low!)} to ${percent(f.high!)})`;
const usable = (f: Fact) => f.sufficient && f.value !== null && f.low !== null && f.high !== null;
const estimate = (f: Fact): RateEstimate => ({ numerator: f.numerator, denominator: f.denominator, rate: f.value, low: f.low, high: f.high, sufficient: f.sufficient });

export function scopeText(s: ResultScope): string {
  return `Period ${day(s.window.from)} to ${lastDay(s.window.to)} (UTC): ${int(s.analysed)} of ${int(s.uploaded)} uploaded conversations were analysed.`;
}

export function factText(f: Fact): string {
  if (!usable(f)) return `${subject(f)}: too few ${FACT_METRICS[f.metric].population} (${int(f.denominator)}) to state ${/^[aeiou]/.test(FACT_METRICS[f.metric].label) ? 'an' : 'a'} ${FACT_METRICS[f.metric].label}.`;
  return `${subject(f)}: ${FACT_METRICS[f.metric].label} ${measured(f)}.`;
}

/** Two facts can be compared only when nothing but the subject differs and both have enough data. */
export function comparable(a: Fact, b: Fact): boolean {
  return a.id !== b.id && usable(a) && usable(b) && a.metric === b.metric && a.subject.dimension === b.subject.dimension && a.subject.dimension !== 'overall' && a.subject.key !== b.subject.key && a.window.from === b.window.from && a.window.to === b.window.to;
}

/**
 * Whether two groups differ, corrected for every pair that could have been picked from the same
 * result (Bonferroni): a model or a reader choosing the most striking pair is a multiple comparison.
 */
function differs(a: Fact, b: Fact, groups: number): boolean {
  const d = compareRates(estimate(a), estimate(b));
  const pairs = Math.max(1, (groups * (groups - 1)) / 2);
  return d.significant && d.pValue !== null && d.pValue * pairs < ALPHA;
}

export function compareText(a: Fact, b: Fact, groups: number): string {
  const label = FACT_METRICS[a.metric].label;
  const [high, low] = a.value! >= b.value! ? [a, b] : [b, a];
  if (!differs(a, b, groups)) return `${subject(a)} and ${subject(b)}: ${label} ${measured(a)} and ${measured(b)}. The difference is not statistically significant.`;
  return `${subject(high)} has a higher ${label} than ${subject(low)}: ${measured(high)} against ${measured(low)}. The difference is statistically significant.`;
}

/** Groups of a result that can be ranked: one metric, one dimension, one window, enough data. */
export function rankable(facts: readonly Fact[]): Fact[] {
  const groups = facts.filter((f) => f.subject.dimension !== 'overall' && usable(f));
  const first = groups[0];
  return first ? groups.filter((f) => f.id === first.id || comparable(first, f)) : [];
}

/** `total` is how many groups were compared when `facts` lists only some of them. */
export function rankText(facts: readonly Fact[], order: 'highest' | 'lowest', total?: number): { text: string; facts: Fact[] } | null {
  const groups = rankable(facts);
  const compared = total ?? groups.length;
  if (groups.length < 2 || compared < groups.length) return null;
  const sorted = [...groups].sort((a, b) => (order === 'highest' ? b.value! - a.value! : a.value! - b.value!) || a.subject.label.localeCompare(b.subject.label));
  const [top, next] = sorted as [Fact, Fact];
  const label = FACT_METRICS[top.metric].label;
  const clear = differs(top, next, compared);
  return {
    text: `${order === 'highest' ? 'Highest' : 'Lowest'} ${label} among ${int(compared)} groups with enough data: ${subject(top)}, ${measured(top)}. Next: ${subject(next)}, ${measured(next)}. ${clear ? 'The gap between them is statistically significant.' : 'The gap between them is not statistically significant, so the order could be chance.'}`,
    facts: [top, next],
  };
}

export function trendText(t: TrendFact): string {
  const { current: now, previous: before } = t;
  const name = subject(now);
  if (t.verdict === 'insufficient_data' || !usable(now) || !usable(before)) return `${name}: too few conversations in one of the two periods to say whether its share changed.`;
  const periods = `${measured(before)} in ${day(before.window.from)} to ${lastDay(before.window.to)}, and ${measured(now)} in ${day(now.window.from)} to ${lastDay(now.window.to)}`;
  if (t.verdict === 'stable') return `${name}: no statistically significant change in its share: ${periods}.`;
  return `${name}: its share of conversations ${t.verdict === 'rising' ? 'rose' : 'fell'} by a statistically significant amount: ${periods}.`;
}

export const quoteText = (e: EvidenceItem) => `Example from conversation ${e.externalId}: \u201C${e.quote.replace(/\s+/g, ' ').trim()}\u201D`;

export type ClaimProblem = 'unknown_result' | 'unknown_fact' | 'inconsistent_fact' | 'unknown_evidence' | 'not_comparable' | 'not_rankable' | 'duplicate_claim';

/** Checked once per object; a result's facts are read many times. */
const checked = new WeakMap<object, boolean>();
function consistent(x: Fact | TrendFact | ResultScope, schema: typeof Fact | typeof TrendFact | typeof ResultScope): boolean {
  let ok = checked.get(x);
  if (ok === undefined) checked.set(x, (ok = schema.safeParse(x).success));
  return ok;
}

/** Turns one claim into its sentence, or says why the results do not support it. */
export function verifyClaim(claim: Claim, results: readonly ToolResult[]): { ok: true; statement: VerifiedStatement } | { ok: false; code: ClaimProblem } {
  if (claim.type === 'limitation') return { ok: true, statement: { type: 'limitation', text: LIMITATIONS[claim.code], citation: null, facts: [], evidence: null } };
  if (claim.type === 'quote') {
    const e = results.flatMap((r) => r.evidence).find((x) => x.id === claim.evidence);
    return e ? { ok: true, statement: { type: 'quote', text: quoteText(e), citation: e.id, facts: [], evidence: e.id } } : { ok: false, code: 'unknown_evidence' };
  }
  const result = results.find((r) => r.id === claim.result);
  if (!result) return { ok: false, code: 'unknown_result' };
  const fact = (id: string) => result.facts.find((f) => f.id === id);
  const done = (type: VerifiedStatement['type'], text: string, facts: Fact[]) => ({ ok: true as const, statement: { type, text, citation: result.id, facts, evidence: null } });
  switch (claim.type) {
    case 'fact': {
      const f = fact(claim.fact);
      if (!f) return { ok: false, code: 'unknown_fact' };
      // Numbers that contradict each other are not repeated, not even the plausible ones (N409).
      return consistent(f, Fact) ? done('fact', factText(f), [f]) : { ok: false, code: 'inconsistent_fact' };
    }
    case 'compare': {
      const a = fact(claim.a);
      const b = fact(claim.b);
      if (!a || !b) return { ok: false, code: 'unknown_fact' };
      if (!consistent(a, Fact) || !consistent(b, Fact)) return { ok: false, code: 'inconsistent_fact' };
      return comparable(a, b) ? done('compare', compareText(a, b, result.ranking?.groups ?? rankable(result.facts).length), [a, b]) : { ok: false, code: 'not_comparable' };
    }
    case 'rank': {
      // One wrong number can change the order of all of them.
      if (!result.facts.every((f) => consistent(f, Fact))) return { ok: false, code: 'inconsistent_fact' };
      if (result.ranking && !result.ranking.orders.includes(claim.order)) return { ok: false, code: 'not_rankable' };
      const r = rankText(result.facts, claim.order, result.ranking?.groups);
      return r ? done('rank', r.text, r.facts) : { ok: false, code: 'not_rankable' };
    }
    case 'trend': {
      const t = result.trends.find((x) => x.id === claim.trend);
      if (!t) return { ok: false, code: 'unknown_fact' };
      return consistent(t, TrendFact) ? done('trend', trendText(t), [t.previous, t.current]) : { ok: false, code: 'inconsistent_fact' };
    }
  }
}

/** The answer's text: one statement per line, each ending in its citation. */
export const renderStatement = (s: VerifiedStatement) => (s.citation ? `${s.text} [${s.citation}]` : s.text);
export const renderAnswer = (statements: readonly VerifiedStatement[]) => statements.map(renderStatement).join('\n');

export function scopeStatement(r: ToolResult): VerifiedStatement | null {
  return r.scope && consistent(r.scope, ResultScope) ? { type: 'scope', text: scopeText(r.scope), citation: r.id, facts: [], evidence: null } : null;
}

/**
 * The full set of claims the results support, in reading order. Used for the deterministic answer
 * when a model's claims do not verify, and by the verifier as the closed world of true sentences.
 */
export function supportedClaims(r: ToolResult): Claim[] {
  const facts = r.facts.map((f): Claim => ({ type: 'fact', result: r.id, fact: f.id }));
  const ranks = rankable(r.facts).length >= 2 ? (['highest', 'lowest'] as const).filter((order) => r.ranking?.orders.includes(order) ?? true).map((order): Claim => ({ type: 'rank', result: r.id, order })) : [];
  return [...ranks, ...facts, ...r.trends.map((t): Claim => ({ type: 'trend', result: r.id, trend: t.id })), ...r.evidence.map((e): Claim => ({ type: 'quote', evidence: e.id }))];
}
