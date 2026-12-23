/**
 * The exact sentences and refusals of the answer checker. It is the last thing between a model and
 * the reader, so its wording, its idea of "comparable" and its reasons are fixed here one by one.
 */
import { compareRates, LIMITATIONS, wilson, type Claim, type Fact, type TrendFact } from '@cie/contracts';
import { describe, expect, it } from 'vitest';
import { checkAnswer, comparable, compareText, factText, INSUFFICIENT_INTRO, NO_RESULT_ANSWER, percent, rankText, renderAnswer, supportedClaims, trendText, verifyClaims, type ToolResult } from '../src';
import { quoteText, rankable } from '../src/chat/statements';

const NOW = { from: '2026-09-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
const BEFORE = { from: '2026-06-01T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' };
function fact(id: string, label: string, k: number, n: number, over: Partial<Fact> = {}): Fact {
  const r = wilson(k, n, 10);
  return { id, kind: 'rate', metric: 'unresolved_rate', subject: { dimension: 'product', key: label, label }, window: NOW, numerator: k, denominator: n, value: r.rate, low: r.low, high: r.high, sufficient: r.sufficient, ...over };
}
const mobile = fact('f2', 'Mobile Plans', 45, 150);
const internet = fact('f3', 'Home Internet', 80, 100);
const all = fact('f1', 'ignored label', 125, 250, { subject: { dimension: 'overall', key: 'all', label: 'ignored label' } });
const share = (id: string, k: number, n: number, window = NOW) => fact(id, 'Billing', k, n, { metric: 'topic_share', subject: { dimension: 'topic', key: 'billing', label: 'Billing' }, window });
/** The difference is computed from the two facts, as the server does: a trend that contradicts them is refused (N409). */
function trend(id: string, verdict: TrendFact['verdict'], over: Partial<TrendFact> = {}): TrendFact {
  const [current, previous] = [over.current ?? share('f1', 40, 100), over.previous ?? share('f2', 10, 100, BEFORE)];
  const d = compareRates({ ...current, rate: current.value }, { ...previous, rate: previous.value });
  return { id, current, previous, difference: d.difference, low: d.low, high: d.high, adjustedPValue: 0.0001, verdict, ...over };
}
const quote = (id: string, text: string) => ({ id, conversationId: 'c1', externalId: `ext-${id}`, segmentId: 's1', segmentIndex: 2, quote: text });
const result = (id: string, over: Partial<ToolResult> = {}): ToolResult => ({ id, tool: 'rate_by_group', args: {}, scope: { window: NOW, uploaded: 1_400, analysed: 250 }, facts: [all, mobile, internet], trends: [], evidence: [], insufficient: false, ...over });
const results = [result('r1', { evidence: [quote('e1', 'It is  still\nnot working. ')] }), result('r2', { tool: 'compare_windows', facts: [], trends: [trend('t1', 'rising'), trend('t2', 'falling', { current: share('f3', 0, 100) })] })];
const check = (line: string) => checkAnswer(line, results);

describe('the sentences', () => {
  it('state subject, metric, counts, population and interval', () => {
    expect(factText(all)).toBe('All conversations: unresolved rate 50% (125 of 250 conversations with a verified outcome; 95% interval 44% to 56%).');
    expect(factText({ ...mobile, metric: 'complaint_rate' })).toBe('Mobile Plans: complaint rate 30% (45 of 150 conversations with a verified sentiment or outcome; 95% interval 23% to 38%).');
  });
  it('do not state a rate that has no value or no interval', () => {
    for (const missing of [{ value: null }, { low: null }, { high: null }, { sufficient: false }]) {
      expect(factText({ ...mobile, metric: 'complaint_rate', ...missing })).toBe('Mobile Plans: too few conversations with a verified sentiment or outcome (150) to state a complaint rate.');
      expect(comparable({ ...mobile, ...missing }, internet)).toBe(false);
      expect(comparable(internet, { ...mobile, ...missing })).toBe(false);
    }
  });
  it('round to whole percents, and only values strictly between are "under" or "over"', () => {
    expect([0.0001, 0.0099, 0.01, 0.014, 0.99, 0.9901, 0.9999].map(percent)).toEqual(['under 1%', 'under 1%', '1%', '1%', '99%', 'over 99%', 'over 99%']);
  });
  it('a rising or falling trend names both periods in order', () => {
    const periods = (a: string, b: string) => `${a}; 95% interval 6% to 17%) in 2026-06-01 to 2026-08-31, and ${b}) in 2026-09-01 to 2026-11-30.`;
    expect(trendText(trend('t1', 'rising'))).toBe(`Billing: its share of conversations rose by a statistically significant amount: ${periods('10% (10 of 100 analysed conversations', '40% (40 of 100 analysed conversations; 95% interval 31% to 50%')}`);
    expect(trendText(results[1]!.trends[1]!)).toMatch(/^Billing: its share of conversations fell by a statistically significant amount: 10% .* and 0% /);
  });
  it('a trend with too little data in either period says only that, whatever its verdict', () => {
    const few = 'Billing: too few conversations in one of the two periods to say whether its share changed.';
    expect(trendText(trend('t1', 'rising', { current: share('f1', 2, 5) }))).toBe(few);
    expect(trendText(trend('t1', 'rising', { previous: share('f2', 2, 5, BEFORE) }))).toBe(few);
    expect(trendText(trend('t1', 'insufficient_data'))).toBe(few);
  });
  it('a quote is one line in quotation marks with its conversation', () => {
    expect(quoteText(quote('e1', ' It is  still\n not working. '))).toBe('Example from conversation ext-e1: “It is still not working.”');
  });
});

describe('comparing and ranking', () => {
  it('needs the same metric, kind of group and period, two different groups, and no overall figure', () => {
    const over = (o: Partial<Fact>) => comparable(mobile, { ...internet, ...o });
    expect(over({})).toBe(true);
    expect(over({ id: mobile.id })).toBe(false);
    expect(over({ metric: 'resolution_rate' })).toBe(false);
    expect(over({ subject: { dimension: 'region', key: 'West', label: 'West' } })).toBe(false);
    expect(over({ subject: { ...mobile.subject } })).toBe(false);
    expect(over({ window: { ...NOW, from: BEFORE.from } })).toBe(false);
    expect(over({ window: { ...NOW, to: '2026-11-01T00:00:00.000Z' } })).toBe(false);
    const overall = (id: string, key: string) => ({ ...all, id, subject: { ...all.subject, key } });
    expect(comparable(overall('f8', 'a'), overall('f9', 'b'))).toBe(false);
  });
  it('a clear interval is not enough when the corrected test does not agree', () => {
    // On its own this pair is significant (p about 0.03); among 6 groups there are 15 pairs.
    const a = fact('f1', 'A', 30, 100);
    const b = fact('f2', 'B', 45, 100);
    expect(compareText(a, b, 6)).toBe('A and B: unresolved rate 30% (30 of 100 conversations with a verified outcome; 95% interval 22% to 40%) and 45% (45 of 100 conversations with a verified outcome; 95% interval 36% to 55%). The difference is not statistically significant.');
  });
  it('ranks only groups that can be compared with the first one', () => {
    const other = fact('f4', 'Other metric', 99, 100, { metric: 'complaint_rate' });
    const past = fact('f5', 'Past', 99, 100, { window: BEFORE });
    expect(rankable([all, mobile, other, internet, past]).map((f) => f.id)).toEqual(['f2', 'f3']);
    expect(rankable([])).toEqual([]);
    expect(rankable([all])).toEqual([]);
  });
  it('orders by value both ways and by name when values are equal', () => {
    const tv = fact('f4', 'TV', 60, 100);
    const names = (order: 'highest' | 'lowest', ...facts: Fact[]) => rankText(facts, order)!.facts.map((f) => f.subject.label);
    expect(names('highest', mobile, tv, internet)).toEqual(['Home Internet', 'TV']);
    expect(names('lowest', tv, internet, mobile)).toEqual(['Mobile Plans', 'TV']);
    expect(names('highest', fact('f7', 'Zeta', 50, 100), fact('f8', 'Alpha', 50, 100))).toEqual(['Alpha', 'Zeta']);
    expect(rankText([mobile, tv, internet], 'highest')!.text).toMatch(/^Highest unresolved rate among 3 groups with enough data: Home Internet, 80% .* Next: TV, 60% .* The gap between them is statistically significant\.$/);
  });
  it('a result without two groups to rank offers no ranking', () => {
    expect(supportedClaims(result('r1', { facts: [all, mobile] })).map((c) => c.type)).toEqual(['fact', 'fact']);
    expect(supportedClaims(results[1]!)).toEqual([{ type: 'trend', result: 'r2', trend: 't1' }, { type: 'trend', result: 'r2', trend: 't2' }]);
  });
});

describe('claims', () => {
  const statements = (...claims: Claim[]) => verifyClaims(claims, results);
  it('each kind carries what it rests on', () => {
    const { statements: s, problems } = statements(
      { type: 'fact', result: 'r1', fact: 'f2' },
      { type: 'compare', result: 'r1', a: 'f2', b: 'f3' },
      { type: 'rank', result: 'r1', order: 'highest' },
      { type: 'trend', result: 'r2', trend: 't2' },
      { type: 'quote', evidence: 'e1' },
      { type: 'limitation', code: 'causation' },
    );
    expect(problems).toEqual([]);
    expect(s.map((x) => [x.type, x.citation, x.facts.map((f) => f.id), x.evidence])).toEqual([
      ['fact', 'r1', ['f2'], null],
      ['compare', 'r1', ['f2', 'f3'], null],
      ['rank', 'r1', ['f3', 'f2'], null],
      ['trend', 'r2', ['f2', 'f3'], null],
      ['quote', 'e1', [], 'e1'],
      ['limitation', null, [], null],
    ]);
    expect(s[3]!.text).toMatch(/fell/);
    expect(s[5]!.text).toBe(LIMITATIONS.causation);
    expect(checkAnswer(renderAnswer(s), results)).toEqual({ ok: true, problems: [], unsupportedNumbers: [], unknownCitations: [] });
  });
  it('unsupported ones are refused with the reason, and the rest stays', () => {
    const { statements: s, problems } = statements(
      { type: 'compare', result: 'r1', a: 'f2', b: 'f99' },
      { type: 'compare', result: 'r1', a: 'f99', b: 'f2' },
      { type: 'compare', result: 'r1', a: 'f1', b: 'f2' },
      { type: 'rank', result: 'r2', order: 'lowest' },
      { type: 'trend', result: 'r2', trend: 't9' },
      { type: 'trend', result: 'r1', trend: 't1' },
      { type: 'fact', result: 'r1', fact: 'f3' },
    );
    expect(problems).toEqual(['unknown_fact', 'unknown_fact', 'not_comparable', 'not_rankable', 'unknown_fact', 'unknown_fact'].map((code, index) => ({ index, code })));
    expect(s.map((x) => x.text)).toEqual([factText(internet)]);
  });
  it('the same statement is shown once', () => {
    const f: Claim = { type: 'fact', result: 'r1', fact: 'f3' };
    expect(statements(f, f, { type: 'compare', result: 'r1', a: 'f2', b: 'f3' }, { type: 'compare', result: 'r1', a: 'f3', b: 'f2' }).statements.map((x) => x.type)).toEqual(['fact', 'compare']);
  });
});

describe('the check', () => {
  it('accepts fixed sentences, extra blank lines and extra spaces, and nothing empty', () => {
    expect(check(`${INSUFFICIENT_INTRO}\n\nExamples:\n   ${factText(internet).replaceAll(' ', '  ')}  [r1] \n${LIMITATIONS.small_sample}`)).toMatchObject({ ok: true, problems: [] });
    expect(check(NO_RESULT_ANSWER).ok).toBe(true);
    expect(NO_RESULT_ANSWER).toBe('There is not enough evidence to answer: no tool returned data for this question.');
    expect(check(' \n ').ok).toBe(false);
  });
  it('counts lines without the blank ones and explains only the wrong line', () => {
    expect(check(`${factText(internet)} [r1]\n\nAll is well [r1].`).problems).toEqual([{ line: 1, code: 'unsupported_statement' }]);
  });
  it('a true sentence needs its own citation', () => {
    expect(check(factText(internet)).problems.map((p) => p.code)).toEqual(['missing_citation', 'unsupported_number', 'unsupported_statement']);
    expect(check(`${factText(internet)} [r2]`).ok).toBe(false);
    expect(check(`${factText(internet)} [e1]`).problems.map((p) => p.code)).toEqual(['unsupported_number', 'unsupported_statement']);
  });
  it.each([
    ['80% are lost [r1]', ['80%']],
    ['from 1,200.5 to -7 % [r1]', ['1,200.5', '-7 %']],
    ['1e9 and 2.5E+10 and 3e-4 [r1]', ['1e9', '2.5E+10', '3e-4']],
    ['a loss of \u22125 or \u20136 [r1]', ['\u22125', '\u20136']],
    ['\uFF18\uFF10\uFF05 and \u0669\u0669 [r1]', ['80%', '\u0669\u0669']],
    ['none at all [r1]', []],
  ])('lists the numbers of a refused line: %s', (line, numbers) => {
    const r = check(line);
    expect(r).toMatchObject({ ok: false, unsupportedNumbers: numbers, unknownCitations: [] });
    expect(r.problems.some((p) => p.code === 'unsupported_number')).toBe(numbers.length > 0);
  });
  it.each([
    ['Bad [r9] and [ e7 ] and [r1].', ['r9', 'e7']],
    ['Known ones [r1] [r2] [e1].', []],
    ['A long bracket [see the appendix].', ['see the appendix']],
  ])('lists the citations that do not exist: %s', (line, unknown) => {
    const r = check(line);
    expect(r.unknownCitations).toEqual(unknown);
    expect(r.problems.some((p) => p.code === 'unknown_citation')).toBe(unknown.length > 0);
    expect(r.problems.some((p) => p.code === 'missing_citation')).toBe(false);
  });
  it.each(['because of price', 'It caused this', 'It causes this', 'the cause is price', 'price causing it', 'due to price', 'This led to losses', 'This leads to losses', 'It results in losses', 'as the result from it', 'It is driven by price', 'thanks to us', 'as a result they left', 'the reason they left'])('names a causal claim: %s', (line) => {
    expect(check(`${line} [r1]`).problems.map((p) => p.code)).toEqual(['causal_claim', 'unsupported_statement']);
  });
  it('facts and trends that are incomplete support nothing', () => {
    const broken = [result('r1', { facts: [{ value: 0.8 } as never], trends: [{ id: 't1', current: share('f1', 40, 100) } as never] }), { id: 'r2', tool: 'topic_overview', args: {} } as never];
    expect(checkAnswer(`${factText(internet)} [r1]`, broken).ok).toBe(false);
    expect(checkAnswer('Anything [r2].', broken).problems).toEqual([{ line: 0, code: 'unsupported_statement' }]);
    expect(checkAnswer(LIMITATIONS.causation, broken).ok).toBe(true);
  });
});
