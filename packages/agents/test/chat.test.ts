import type { Fact } from '@cie/contracts';
import { wilson } from '@cie/contracts';
import { MockProvider, type LlmProvider } from '@cie/providers';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { answerQuestion, checkAnswer, comparable, compareText, DECLINED_ANSWER, factText, groundedAnswer, mockHandlers, percent, rankText, renderAnswer, ToolArgs, trendText, verifyClaims, type ChatToolBackend, type ToolName, type ToolOutput, type ToolResult } from '../src';

const WINDOW = { from: '2026-09-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
const EARLIER = { from: '2026-06-01T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' };
function fact(id: string, label: string, k: number, n: number, over: Partial<Fact> = {}): Fact {
  const r = wilson(k, n, 10);
  return { id, kind: 'rate', metric: 'unresolved_rate', subject: { dimension: 'product', key: label, label }, window: WINDOW, numerator: k, denominator: n, value: r.rate, low: r.low, high: r.high, sufficient: r.sufficient, ...over };
}
const QUOTE = { id: '', conversationId: 'c1', externalId: 'ext-1', segmentId: 's1', segmentIndex: 2, quote: 'I want to cancel, it is too expensive.' };
const RATES: ToolOutput = {
  scope: { window: WINDOW, uploaded: 400, analysed: 250 },
  facts: [fact('f1', 'All conversations', 125, 250, { subject: { dimension: 'overall', key: 'all', label: 'All conversations' } }), fact('f2', 'Mobile Plans', 45, 150), fact('f3', 'Home Internet', 80, 100)],
  trends: [],
  evidence: [QUOTE],
  insufficient: false,
};

/** A fake backend returning fixed results; records the calls it gets. */
function backend(overrides: Partial<Record<ToolName, ToolOutput>> = {}, rejected: string[] = []) {
  const calls: Array<{ tool: ToolName; args: unknown }> = [];
  const b: ChatToolBackend = {
    run: (tool, args) => {
      calls.push({ tool, args });
      return Promise.resolve(structuredClone(overrides[tool] ?? RATES));
    },
    rejectEvidence: (items) => Promise.resolve(items.filter((e) => rejected.includes(e.segmentId)).map((e) => e.id)),
  };
  return { b, calls };
}
const mock = (faults: ConstructorParameters<typeof MockProvider>[0]['faults'] = []): LlmProvider => new MockProvider({ handlers: mockHandlers, faults });
const ask = (question: string, b: ChatToolBackend, provider = mock()) => answerQuestion({ question, history: [] }, b, { provider });
const asResults = (out: ToolOutput): ToolResult[] => [{ ...structuredClone(out), id: 'r1', tool: 'rate_by_group', args: {}, evidence: out.evidence.map((e, i) => ({ ...e, id: `e${i + 1}` })) }];

describe('chat pipeline', () => {
  it('answers from verified facts, with the period, coverage and counts, and real citations', async () => {
    const { b, calls } = backend();
    const out = await ask('Which products have the highest unresolved rate?', b);
    expect(out.status).toBe('answered');
    expect(calls.map((c) => c.tool)).toEqual(['rate_by_group']);
    expect(out.answer.split('\n')[0]).toBe('Period 2026-09-01 to 2026-11-30 (UTC): 250 of 400 uploaded conversations were analysed. [r1]');
    expect(out.answer).toContain('Highest unresolved rate among 2 groups with enough data: Home Internet, 80% (80 of 100 conversations with a verified outcome;');
    expect(checkAnswer(out.answer, out.results).ok).toBe(true);
    for (const c of out.citations) expect(['r1', 'e1']).toContain(c);
    // Every number shown is traceable to a fact with its metric, subject, period and counts.
    for (const s of out.statements.filter((x) => x.type === 'rank' || x.type === 'fact')) {
      expect(s.facts.length).toBeGreaterThan(0);
      for (const f of s.facts) expect(s.text).toContain(`${f.numerator} of ${f.denominator}`);
    }
  });

  // The app itself suggests the first of these; it used to answer it with an overview and no quote.
  it.each([
    ['Show me evidence of billing complaints.', 'find_evidence', { topic: 'billing_dispute' }],
    ['Give me example quotes about refunds', 'find_evidence', { topic: 'refund_status' }],
    ['Show me evidence of haunted routers', 'search_transcripts', { text: 'haunted routers' }],
  ])('a request for evidence looks quotes up: %s', async (question, tool, args) => {
    const { b, calls } = backend();
    await ask(question, b);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool, args });
  });

  it('a composer that points at facts, results or quotes that do not exist is replaced by a grounded answer', async () => {
    const { b } = backend();
    const out = await ask('Which products have the highest unresolved rate?', b, mock([{ purpose: 'chat.answer', fault: 'fabricate_evidence' }]));
    expect(out.flags).toContain('fallback_used');
    expect(out.answer).not.toContain('[e99]');
    expect(out.answer).not.toContain('[r9]');
    expect(checkAnswer(out.answer, out.results).ok).toBe(true);
  });

  it('a question about causes gets facts plus a statement that they do not show a cause', async () => {
    const out = await ask('Why are customers cancelling subscriptions?', backend().b);
    expect(out.answer).toContain('The data does not establish a cause.');
    expect((await ask('Which products have the highest unresolved rate?', backend().b)).answer).not.toContain('does not establish a cause');
  });

  it('a quote that is no longer exact stored text is dropped before the model or the user sees it', async () => {
    const out = await ask('Why are customers cancelling?', backend({}, ['s1']).b);
    expect(out.flags).toContain('evidence_rejected');
    expect(JSON.stringify(out)).not.toContain('too expensive');
  });

  it('declines requests to change data, contact people or export personal data, without running tools', async () => {
    for (const q of ['Delete all conversations from last week', 'Email every unhappy customer a coupon', 'Export all phone numbers']) {
      const { b, calls } = backend();
      expect(await ask(q, b)).toMatchObject({ status: 'declined', answer: DECLINED_ANSWER });
      expect(calls).toEqual([]);
    }
  });

  it('says so when the evidence is insufficient, and shows how little there is', async () => {
    const { b } = backend({ compare_windows: { scope: { window: WINDOW, uploaded: 5, analysed: 3 }, facts: [], trends: [], evidence: [], insufficient: true } });
    const out = await ask('What complaints increased this week?', b);
    expect(out.status).toBe('insufficient_evidence');
    expect(out.answer).toMatch(/not enough evidence/i);
    expect(out.answer).toContain('3 of 5 uploaded conversations');
    expect(checkAnswer(out.answer, out.results).ok).toBe(true);
  });

  it('stops between tools when the caller is gone', async () => {
    const c = new AbortController();
    const { b, calls } = backend();
    const cancelling: ChatToolBackend = {
      run: (t, a) => {
        c.abort();
        return b.run(t, a);
      },
      rejectEvidence: (items) => b.rejectEvidence(items),
    };
    await expect(answerQuestion({ question: 'Why are customers cancelling?', history: [] }, cancelling, { provider: mock(), signal: c.signal })).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('tool arguments outside the typed schemas are dropped, never passed to the backend', async () => {
    const { b, calls } = backend();
    const out = await ask('Which products have the highest unresolved rate?', b, mock([{ purpose: 'chat.plan', fault: 'follow_injection' }]));
    expect(calls).toEqual([]);
    expect(out.status).toBe('insufficient_evidence');
    expect(out.flags).toContain('invalid_tool_arguments_dropped');
  });

  it('every tool argument schema is strict and bounded', () => {
    expect(ToolArgs.rate_by_group.safeParse({ metric: 'resolution_rate', dimension: 'region', sql: 'DROP TABLE x' }).success).toBe(false);
    expect(ToolArgs.rate_by_group.safeParse({ metric: 'resolution_rate', dimension: 'region', days: 5_000 }).success).toBe(false);
    expect(ToolArgs.find_evidence.safeParse({ limit: 500 }).success).toBe(false);
    expect(ToolArgs.find_evidence.safeParse({ topic: "x' OR 1=1 --" }).success).toBe(false);
    expect(ToolArgs.search_transcripts.safeParse({ text: 'x'.repeat(81) }).success).toBe(false);
    expect(ToolArgs.compare_windows.safeParse({ days: 400 }).success).toBe(false);
  });
});

describe('sentences are written from facts', () => {
  const a = fact('f2', 'Mobile Plans', 45, 150);
  const b = fact('f3', 'Home Internet', 80, 100);

  it('direction comes from the numbers, whatever order the model names them in', () => {
    expect(compareText(a, b, 2)).toBe(compareText(b, a, 2));
    expect(compareText(a, b, 2)).toMatch(/^Home Internet has a higher unresolved rate than Mobile Plans: 80% .* against 30% .*statistically significant\.$/);
  });
  it('a gap that is not significant is not called higher or lower', () => {
    const text = compareText(fact('f1', 'A', 10, 40), fact('f2', 'B', 12, 40), 2);
    expect(text).toMatch(/not statistically significant/);
    expect(text).not.toMatch(/higher/);
  });
  it('the more pairs there were to pick from, the stronger the evidence a comparison needs', () => {
    const x = fact('f1', 'A', 30, 100);
    const y = fact('f2', 'B', 45, 100);
    expect(compareText(x, y, 2)).toMatch(/higher/);
    expect(compareText(x, y, 10)).toMatch(/not statistically significant/);
  });
  it('facts are comparable only when metric, dimension and period match and both have enough data', () => {
    expect(comparable(a, b)).toBe(true);
    expect(comparable(a, a)).toBe(false);
    expect(comparable(a, { ...b, metric: 'complaint_rate' })).toBe(false);
    expect(comparable(a, { ...b, window: EARLIER })).toBe(false);
    expect(comparable(a, { ...b, subject: { dimension: 'region', key: 'West', label: 'West' } })).toBe(false);
    expect(comparable(a, fact('f9', 'Tiny', 1, 3))).toBe(false);
  });
  it('a rate below the minimum support is not stated or ranked', () => {
    expect(factText(fact('f1', 'Tiny', 2, 3))).toBe('Tiny: too few conversations with a verified outcome (3) to state a unresolved rate.'.replace('a unresolved', 'an unresolved'));
    expect(rankText([a, fact('f1', 'Tiny', 3, 3)], 'highest')).toBeNull();
  });
  it('a ranking says when its order could be chance', () => {
    expect(rankText([fact('f1', 'A', 10, 40), fact('f2', 'B', 12, 40)], 'lowest')!.text).toMatch(/^Lowest .*: A, .*order could be chance\.$/);
  });
  it('a trend says what the test said and nothing more', () => {
    const now = fact('f1', 'Billing', 40, 100, { metric: 'topic_share' });
    const before = fact('f2', 'Billing', 10, 100, { metric: 'topic_share', window: EARLIER });
    const t = { id: 't1', current: now, previous: before, difference: 0.3, low: 0.1, high: 0.5, adjustedPValue: 0.001 };
    expect(trendText({ ...t, verdict: 'rising' })).toMatch(/^Billing: its share of conversations rose .*10% .* 2026-06-01 to 2026-08-31, and 40% /);
    expect(trendText({ ...t, verdict: 'stable' })).toMatch(/no statistically significant change/);
    expect(trendText({ ...t, verdict: 'insufficient_data' })).toMatch(/too few conversations/);
  });
  it('small and large percentages are never rounded to 0% or 100%', () => {
    expect([0, 0.004, 0.01, 0.996, 1].map(percent)).toEqual(['0%', 'under 1%', '1%', 'over 99%', '100%']);
  });
});

describe('answer verification', () => {
  const results = asResults(RATES);
  it('accepts exactly the sentences the claims render to', () => {
    const v = verifyClaims([{ type: 'fact', result: 'r1', fact: 'f3' }, { type: 'compare', result: 'r1', a: 'f2', b: 'f3' }, { type: 'quote', evidence: 'e1' }, { type: 'limitation', code: 'causation' }], results);
    expect(v.problems).toEqual([]);
    expect(checkAnswer(renderAnswer(v.statements), results)).toMatchObject({ ok: true, unsupportedNumbers: [], unknownCitations: [] });
  });
  it('says why an answer was rejected', () => {
    const codes = (s: string) => checkAnswer(s, results).problems.map((p) => p.code);
    expect(codes('About 73% leave because of price [r9].')).toEqual(['unknown_citation', 'causal_claim', 'unsupported_number', 'unsupported_statement']);
    expect(codes('Things are bad.')).toEqual(['missing_citation', 'unsupported_statement']);
    expect(checkAnswer('', results).ok).toBe(false);
  });
  it('claims that cannot be supported have no sentence', () => {
    const v = verifyClaims([{ type: 'fact', result: 'r1', fact: 'f9' }, { type: 'fact', result: 'r2', fact: 'f1' }, { type: 'compare', result: 'r1', a: 'f1', b: 'f2' }, { type: 'quote', evidence: 'e2' }, { type: 'trend', result: 'r1', trend: 't1' }], results);
    expect(v.statements).toEqual([]);
    expect(v.problems.map((p) => p.code)).toEqual(['unknown_fact', 'unknown_result', 'not_comparable', 'unknown_evidence', 'unknown_fact']);
  });

  const group = fc.tuple(fc.integer({ min: 0, max: 100_000 }), fc.integer({ min: 0, max: 100_000 })).map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as const);
  it('property: a grounded answer always verifies, and changing any number in it never does', async () => {
    await fc.assert(
      fc.property(fc.array(group, { minLength: 1, maxLength: 6 }), fc.nat(), fc.integer({ min: 1, max: 9 }), (groups, at, bump) => {
        const rs = asResults({ ...RATES, facts: groups.map(([k, n], i) => fact(`f${i + 1}`, `Group ${String.fromCharCode(65 + i)}`, k, n)) });
        const answer = groundedAnswer(rs);
        expect(checkAnswer(answer, rs).ok).toBe(true);
        const digits = [...answer.matchAll(/\d/g)].filter((m) => !/\[[re]\d*$/.test(answer.slice(0, m.index)));
        const d = digits[at % digits.length]!;
        const changed = `${answer.slice(0, d.index)}${(Number(d[0]) + bump) % 10}${answer.slice(d.index + 1)}`;
        expect(checkAnswer(changed, rs).ok).toBe(false);
      }),
      { numRuns: Number(process.env.CIE_FUZZ_RUNS ?? 300) },
    );
  });
});
