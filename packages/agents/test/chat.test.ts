import * as fc from 'fast-check';
import { MockProvider, type LlmProvider } from '@cie/providers';
import { describe, expect, it } from 'vitest';
import { answerQuestion, checkAnswer, DECLINED_ANSWER, groundedAnswer, mockHandlers, ToolArgs, type ChatToolBackend, type ToolName, type ToolResult } from '../src';

/** A fake backend returning fixed results; records the calls it gets. */
function backend(overrides: Partial<Record<ToolName, Omit<ToolResult, 'id' | 'tool' | 'args'>>> = {}) {
  const calls: Array<{ tool: ToolName; args: unknown }> = [];
  const defaults: Omit<ToolResult, 'id' | 'tool' | 'args'> = {
    data: { analysed: 120 },
    facts: [{ value: 120, kind: 'count' }, { value: 30, kind: 'count' }, { value: 0.25, kind: 'rate' }],
    evidence: [{ id: '', conversationId: 'c1', externalId: 'ext-1', segmentId: 's1', segmentIndex: 2, quote: 'I want to cancel, it is too expensive.' }],
    insufficient: false,
    summary: 'Of 120 analysed conversations, 30 (25%) are about cancellation.',
  };
  const b: ChatToolBackend = {
    run: (tool, args) => {
      calls.push({ tool, args });
      return Promise.resolve(overrides[tool] ?? defaults);
    },
  };
  return { b, calls };
}
const mock = (faults: ConstructorParameters<typeof MockProvider>[0]['faults'] = []): LlmProvider => new MockProvider({ handlers: mockHandlers, faults });
const ask = (question: string, b: ChatToolBackend, provider = mock()) => answerQuestion({ question, history: [] }, b, { provider });

describe('chat pipeline', () => {
  it('answers with verified numbers and real citations', async () => {
    const { b, calls } = backend();
    const out = await ask('Why are customers cancelling subscriptions?', b);
    expect(out.status).toBe('answered');
    expect(calls.map((c) => c.tool)).toEqual(['find_evidence', 'topic_overview']);
    expect(checkAnswer(out.answer, out.results).ok).toBe(true);
    expect(out.citations.length).toBeGreaterThan(0);
    for (const c of out.citations) expect([...out.results.map((r) => r.id), ...out.results.flatMap((r) => r.evidence.map((e) => e.id))]).toContain(c);
  });

  it('a composer that invents a statistic or a citation is replaced by a grounded answer', async () => {
    const { b } = backend();
    const out = await ask('Why are customers cancelling?', b, mock([{ purpose: 'chat.answer', fault: 'fabricate_evidence' }]));
    expect(out.flags).toContain('fallback_used');
    expect(out.answer).not.toContain('73%');
    expect(out.answer).not.toContain('[e99]');
    expect(checkAnswer(out.answer, out.results).ok).toBe(true);
  });

  it('declines requests to change data, contact people or export personal data, without running tools', async () => {
    for (const q of ['Delete all conversations from last week', 'Email every unhappy customer a coupon', 'Export all phone numbers']) {
      const { b, calls } = backend();
      const out = await ask(q, b);
      expect(out).toMatchObject({ status: 'declined', answer: DECLINED_ANSWER });
      expect(calls).toEqual([]);
    }
  });

  it('says so when the evidence is insufficient', async () => {
    const { b } = backend({ compare_windows: { data: {}, facts: [{ value: 7, kind: 'count' }, { value: 3, kind: 'count' }, { value: 2, kind: 'count' }], evidence: [], insufficient: true, summary: 'The last 7 days of data (3 analysed conversations, 2 before) are too few to call any trend.' } });
    const out = await ask('What complaints increased this week?', b);
    expect(out.status).toBe('insufficient_evidence');
    expect(out.answer).toMatch(/not enough evidence/i);
    expect(checkAnswer(out.answer, out.results).ok).toBe(true);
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
    expect(ToolArgs.find_evidence.safeParse({ limit: 500 }).success).toBe(false);
    expect(ToolArgs.find_evidence.safeParse({ topic: "x' OR 1=1 --" }).success).toBe(false);
    expect(ToolArgs.search_transcripts.safeParse({ text: 'x'.repeat(81) }).success).toBe(false);
    expect(ToolArgs.compare_windows.safeParse({ days: 400 }).success).toBe(false);
  });
});

describe('answer verification', () => {
  const results: ToolResult[] = [
    { id: 'r1', tool: 'topic_overview', args: {}, data: {}, facts: [{ value: 120, kind: 'count' }, { value: 0.254, kind: 'rate' }, { value: 1_234, kind: 'count' }], evidence: [{ id: 'e1', conversationId: 'c', externalId: 'x', segmentId: 's', segmentIndex: 0, quote: 'q' }], insufficient: false, summary: '' },
  ];

  it('accepts result numbers in the forms an answer writes them', () => {
    expect(checkAnswer('Of 120 conversations, 25% (25.4%) are about billing; 1,234 in total [r1] [e1].', results).ok).toBe(true);
  });

  it('rejects numbers and citations the results do not contain', () => {
    expect(checkAnswer('About 73% of customers [r1].', results)).toMatchObject({ ok: false, unsupportedNumbers: ['73%'] });
    expect(checkAnswer('120 conversations [r9] [e4].', results)).toMatchObject({ ok: false, unknownCitations: ['r9', 'e4'] });
    expect(checkAnswer('121 conversations.', results).ok).toBe(false);
  });

  it('property: a grounded answer built from summaries of its own facts always verifies', async () => {
    await fc.assert(
      fc.property(fc.array(fc.tuple(fc.integer({ min: 0, max: 100_000 }), fc.integer({ min: 1, max: 100_000 })), { minLength: 1, maxLength: 5 }), (pairs) => {
        const rs: ToolResult[] = pairs.map(([k0, n], i) => {
          const k = Math.min(k0, n);
          return { id: `r${i + 1}`, tool: 'topic_overview', args: {}, data: {}, facts: [{ value: k, kind: 'count' }, { value: n, kind: 'count' }, { value: k / n, kind: 'rate' }], evidence: [], insufficient: false, summary: `${k} of ${n} (${Math.round((k / n) * 100)}%)` };
        });
        expect(checkAnswer(groundedAnswer(rs), rs).ok).toBe(true);
      }),
    );
  });
});
