/** Release-hardening cases for facts and sampling: N409, N410, and P412 (ranking a list that was cut). */
import { compareRates, Fact, TrendFact, wilson, type FactWindow } from '@cie/contracts';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkAnswer, renderStatement, stratifiedSample, supportedClaims, validateProposal, verifyClaim, verifyClaims, type PlannerInsight, type ToolResult } from '../src';
import { scopeStatement } from '../src/chat/statements';

const window: FactWindow = { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
const before: FactWindow = { from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' };
const fact = (id: string, key: string, k: number, n: number, over: Partial<Fact> = {}): Fact => {
  const r = wilson(k, n, 10);
  return { id, kind: 'rate', metric: 'unresolved_rate', subject: { dimension: 'product', key, label: key }, window, numerator: k, denominator: n, value: r.rate, low: r.low, high: r.high, sufficient: r.sufficient, ...over };
};
const result = (facts: Fact[], over: Partial<ToolResult> = {}): ToolResult => ({ id: 'r1', tool: 'rate_by_group', args: {}, scope: null, facts, trends: [], evidence: [], insufficient: false, ...over });

/** 30 of 100, with one thing about it untrue. */
const CONTRADICTIONS: Array<[string, Partial<Fact>]> = [
  ['a numerator above the denominator', { numerator: 130 }],
  ['a percentage that is not numerator over denominator', { value: 0.9 }],
  ['a percentage for an empty denominator', { numerator: 0, denominator: 0, sufficient: false }],
  ['no percentage although there is a denominator', { value: null }],
  ['an interval that does not contain the value', { low: 0.6, high: 0.8 }],
  ['an interval that is upside down', { low: 0.4, high: 0.2 }],
  ['half an interval', { high: null }],
  ['enough data claimed for an empty group', { numerator: 0, denominator: 0, value: null, low: null, high: null, sufficient: true }],
];

describe('N409 facts whose numbers contradict each other', () => {
  it.each(CONTRADICTIONS)('%s: not a fact', (_name, over) => {
    expect(Fact.safeParse(fact('f1', 'A', 30, 100)).success).toBe(true);
    expect(Fact.safeParse(fact('f1', 'A', 30, 100, over)).success).toBe(false);
  });
  it.each(CONTRADICTIONS)('%s: no sentence is written from it, and one written elsewhere is rejected', (_name, over) => {
    const good = fact('f1', 'A', 30, 100);
    const bad = result([{ ...good, ...over }, fact('f2', 'B', 60, 100)]);
    for (const claim of [{ type: 'fact', result: 'r1', fact: 'f1' }, { type: 'compare', result: 'r1', a: 'f1', b: 'f2' }, { type: 'rank', result: 'r1', order: 'highest' }] as const) {
      expect(verifyClaim(claim, [bad]), claim.type).toEqual({ ok: false, code: 'inconsistent_fact' });
    }
    const honest = verifyClaims([{ type: 'fact', result: 'r1', fact: 'f1' }], [result([good])]).statements[0]!;
    expect(checkAnswer(renderStatement(honest), [result([good])]).ok).toBe(true);
    expect(checkAnswer(renderStatement(honest), [bad]).ok).toBe(false);
  });
  it('every fact built from real counts passes', async () => {
    await fc.assert(
      fc.property(fc.nat(100_000), fc.nat(100_000), (a, b) => Fact.safeParse(fact('f1', 'A', Math.min(a, b), Math.max(a, b))).success),
      { numRuns: Number(process.env.CIE_FUZZ_RUNS ?? 500) },
    );
  });

  const share = (id: string, k: number, w: FactWindow, key = 'late_fee'): Fact => fact(id, key, k, 200, { metric: 'topic_share', subject: { dimension: 'topic', key, label: key }, window: w });
  const change = compareRates(wilson(80, 200, 10), wilson(20, 200, 10));
  const trend: TrendFact = { id: 't1', current: share('f1', 80, window), previous: share('f2', 20, before), difference: change.difference, low: change.low, high: change.high, adjustedPValue: 0.0001, verdict: 'rising' };
  it('a trend must agree with its two facts, its interval and its test', () => {
    expect(TrendFact.safeParse(trend).success).toBe(true);
    const wrong: Array<[string, Partial<TrendFact>]> = [
      ['the difference is not current minus previous', { difference: -0.3, low: -0.38, high: -0.21 }],
      ['the interval misses the difference', { low: 0.5, high: 0.6 }],
      ['"rising" for a fall', { verdict: 'falling' }],
      ['"rising" without significance', { adjustedPValue: 0.4 }],
      ['"rising" with an interval across zero', { low: -0.1 }],
      ['two different topics', { previous: share('f2', 20, before, 'refund_status') }],
      ['the periods are the wrong way round', { current: share('f1', 80, before), previous: share('f2', 20, window) }],
    ];
    for (const [name, over] of wrong) {
      const t = { ...trend, ...over };
      expect(TrendFact.safeParse(t).success, name).toBe(false);
      expect(verifyClaim({ type: 'trend', result: 'r1', trend: 't1' }, [result([], { tool: 'compare_windows', trends: [t] })]), name).toEqual({ ok: false, code: 'inconsistent_fact' });
    }
    expect(verifyClaim({ type: 'trend', result: 'r1', trend: 't1' }, [result([], { tool: 'compare_windows', trends: [trend] })]).ok).toBe(true);
  });
});

describe('N410 sample sizes', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ i, g: i % 3 ? 'a' : 'b' }));
  it.each([Number.NaN, -1, -0.5, 2.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 60, '3' as unknown as number, null as unknown as number, undefined as unknown as number])('%s is refused', (size) => {
    expect(() => stratifiedSample(items, size, (x) => x.g, 1)).toThrow(RangeError);
  });
  it('a seed that is not a number is refused: the sample could not be repeated knowingly', () => {
    for (const seed of [Number.NaN, Number.POSITIVE_INFINITY]) expect(() => stratifiedSample(items, 3, (x) => x.g, seed)).toThrow(RangeError);
  });
  it('for every valid size: exactly that many different items, and a report that adds up', async () => {
    await fc.assert(
      fc.property(fc.array(fc.constantFrom('a', 'b', 'c', 'd'), { maxLength: 60 }), fc.nat(80), fc.integer(), (groups, size, seed) => {
        const all = groups.map((g, i) => ({ g, i }));
        const { sample, strata } = stratifiedSample(all, size, (x) => x.g, seed);
        expect(sample).toHaveLength(Math.min(size, all.length));
        expect(new Set(sample.map((s) => s.i)).size).toBe(sample.length);
        expect(strata.reduce((n, s) => n + s.sampled, 0)).toBe(sample.length);
      }),
      { numRuns: Number(process.env.CIE_FUZZ_RUNS ?? 500) },
    );
  });
});

describe('P412 ranking when a result lists only some of the groups', () => {
  const facts = [fact('f1', 'A', 65, 200), fact('f2', 'B', 40, 200), fact('f3', 'C', 20, 200)];
  const rank = (order: 'highest' | 'lowest', over: Partial<ToolResult>) => verifyClaim({ type: 'rank', result: 'r1', order }, [result(facts, over)]);
  it('says how many groups were compared, not how many are listed', () => {
    const v = rank('highest', { ranking: { groups: 25, orders: ['highest', 'lowest'] } });
    expect(v.ok && v.statement.text).toMatch(/^Highest unresolved rate among 25 groups with enough data: A,/);
  });
  it('an end that may be missing from the list is not ranked', () => {
    expect(rank('lowest', { ranking: { groups: 25, orders: ['highest'] } })).toEqual({ ok: false, code: 'not_rankable' });
    expect(rank('highest', { ranking: { groups: 25, orders: ['highest'] } }).ok).toBe(true);
    // Nor is it offered to the fallback answer, which lists what the result supports.
    const offered = (orders: Array<'highest' | 'lowest'>) => supportedClaims(result(facts, { ranking: { groups: 25, orders } })).flatMap((c) => (c.type === 'rank' ? [c.order] : []));
    expect(offered(['highest'])).toEqual(['highest']);
    expect(offered(['highest', 'lowest'])).toEqual(['highest', 'lowest']);
    expect(offered([])).toEqual([]);
  });
  it('fewer groups compared than are listed is a contradiction, so nothing is ranked', () => {
    expect(rank('highest', { ranking: { groups: 2, orders: ['highest', 'lowest'] } })).toEqual({ ok: false, code: 'not_rankable' });
    expect(rank('highest', { ranking: { groups: 3, orders: ['highest', 'lowest'] } }).ok).toBe(true);
  });
  it('a scope that counts more analysed than uploaded conversations is not stated', () => {
    const scoped = (analysed: number) => scopeStatement(result([], { scope: { window, uploaded: 100, analysed } }));
    expect(scoped(100)).toMatchObject({ type: 'scope', citation: 'r1', facts: [], evidence: null });
    expect(scoped(101)).toBeNull();
  });
  it('corrects significance for every group that was compared', () => {
    // 65 against 40 of 200 is significant among 3 groups, but not after correcting for the 300 pairs of 25.
    const text = (groups: number) => {
      const v = rank('highest', { ranking: { groups, orders: ['highest'] } });
      return v.ok ? v.statement.text : '';
    };
    expect(text(3)).toContain('The gap between them is statistically significant');
    expect(text(25)).toContain('not statistically significant');
  });
});

describe('P405 a proposed action must not carry a customer\'s words', () => {
  const quote = 'my daughter Ana is in hospital and I cannot pay the bill this month';
  const insight: PlannerInsight = { id: 'i', kind: 'topic_rising', title: 'Rising: late fee', description: '80 of 200 conversations.', status: 'confirmed', topic: 'late_fee', evidence: [{ segmentId: 's', quote, suspect: false }] };
  const propose = (body: string, rationale = 'The share rose.') => validateProposal(insight, { actionType: 'internal_task', payload: { title: 'Look into late fees', body, team: 'Quality', dueInDays: 7 }, rationale }).problems;
  it('a copied quote is refused in the payload and in the rationale, whatever its case or punctuation', () => {
    expect(propose(`A customer said: "${quote}".`)).toContain('quotes_customer');
    expect(propose('Check this: My daughter Ana, is in HOSPITAL and - I cannot pay.')).toContain('quotes_customer');
    expect(propose('Look into it.', `Because "${quote}"`)).toContain('quotes_customer');
  });
  it('ordinary wording that shares a few words is fine', () => {
    expect(propose('Find out why customers cannot pay the bill this month, and report back.')).toEqual([]);
  });
});
