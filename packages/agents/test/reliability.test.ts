/** Phase 3 (2026-12-22 audit): unsupported topics, unverified facts, confidence, discovery inputs, coverage. */
import { MockProvider } from '@cie/providers';
import { describe, expect, it } from 'vitest';
import { aggregate, analyzeConversations, discoverTaxonomy, discoveryView, extractionAgent, extractWithCritic, mockHandlers, UNKNOWN_TOPIC, type ConversationView, type ExtractionOutput, type TaxonomyTopic } from '../src';
import { BILLING, conversation, mockContext, OUTAGE } from './helpers';

const TAXONOMY: TaxonomyTopic[] = [
  { key: 'billing_dispute', label: 'Billing dispute', description: 'x' },
  { key: 'service_outage', label: 'Service outage', description: 'x' },
  { key: UNKNOWN_TOPIC, label: 'Unclassified', description: 'x' },
];

const blank = (): ExtractionOutput => ({
  schemaVersion: 'extraction.v3',
  intent: { status: 'not_mentioned' },
  product: { status: 'not_mentioned' },
  issue: { status: 'not_mentioned' },
  sentiment: { status: 'not_mentioned' },
  urgency: { status: 'not_mentioned' },
  resolution: { status: 'not_mentioned' },
  nextStep: { status: 'not_mentioned' },
  topics: [],
  confidence: 0.99,
});

/** A provider whose extraction step returns `output`; the critic uses the real mock rules. */
const scripted = (output: (data: unknown) => unknown) => ({ provider: new MockProvider({ handlers: { 'extraction.extract': output, 'critic.review': mockHandlers['critic.review']! } }) });

describe('topics need evidence and verification', () => {
  const c = conversation('t1', BILLING);
  const seg = c.segments[1]!;
  const q = (quote: string) => {
    const at = seg.text.indexOf(quote);
    return { segmentId: seg.id, start: at, end: at + quote.length, quote };
  };

  it('a topic whose quote is not in the conversation is not assigned', () => {
    const { result, problems } = extractionAgent.review({ conversation: c, taxonomy: TAXONOMY, feedback: [] }, { ...blank(), topics: [{ key: 'service_outage', confidence: 0.9, evidence: [{ segmentId: seg.id, start: 0, end: 10, quote: 'the network is down' }] }] });
    expect(result.topics).toEqual([]);
    expect(problems).toContainEqual({ code: 'topic_without_evidence', path: 'topics.0', severity: 'error' });
  });

  it('"unclassified" cannot be claimed as a topic', () => {
    const { result } = extractionAgent.review({ conversation: c, taxonomy: TAXONOMY, feedback: [] }, { ...blank(), topics: [{ key: UNKNOWN_TOPIC, confidence: 1, evidence: [q('charged twice')] }] });
    expect(result.topics).toEqual([]);
  });

  it('a primary topic the critic cannot support is never accepted, and the record needs review', async () => {
    // The quote is real, but it shows a billing problem, not an outage.
    const record = await extractWithCritic(c, TAXONOMY, scripted(() => ({ ...blank(), topics: [{ key: 'service_outage', confidence: 0.95, evidence: [q('I was charged twice this month')] }] })), { maxRounds: 1 });
    expect(record.topics[0]).toMatchObject({ key: 'service_outage', review: 'needs_review' });
    expect(record.topics[0]!.reasons).toContain('critic_fail:quote_does_not_support_value');
    expect(record.status).toBe('needs_review');
  });

  it('secondary topics are kept but never marked accepted', async () => {
    const record = await extractWithCritic(conversation('t2', [...BILLING, ['customer', 'And my internet has been down since this morning.']]), TAXONOMY, mockContext());
    expect(record.topics[0]).toMatchObject({ key: 'billing_dispute', review: 'accepted' });
    expect(record.topics.slice(1).every((t) => t.review === 'needs_review' && t.reasons.includes('not_verified'))).toBe(true);
  });
});

describe('confidence is never higher than what was verified', () => {
  it('a model claiming 0.99 with nothing verifiable gets support-capped confidence', async () => {
    const c = conversation('cf1', BILLING);
    const seg = c.segments[1]!;
    const quote = 'I was charged twice this month';
    const at = seg.text.indexOf(quote);
    // Two claims, both wrong for their quotes: the critic fails both.
    const out = { ...blank(), sentiment: { status: 'present', value: 'positive', evidence: [{ segmentId: seg.id, start: at, end: at + quote.length, quote }] }, resolution: { status: 'present', value: 'resolved', evidence: [{ segmentId: seg.id, start: at, end: at + quote.length, quote }] } };
    const record = await extractWithCritic(c, TAXONOMY, scripted(() => out), { maxRounds: 0 });
    expect(record.modelConfidence).toBe(0.99);
    expect(record.support).toBe(0);
    expect(record.confidence).toBe(0);
  });

  it('a fully verified extraction keeps the model confidence when it is below support', async () => {
    const record = await extractWithCritic(conversation('cf2', BILLING), TAXONOMY, mockContext());
    expect(record.support).toBe(1);
    expect(record.confidence).toBe(record.modelConfidence);
  });
});

describe('discovery inputs', () => {
  const systemOnly = (id: string): ConversationView => ({ id, product: null, region: null, startedAt: '2026-10-01T10:00:00Z', segments: [{ id: `${id}-s0`, index: 0, speaker: 'system', text: 'Call recording started.' }] });

  it('a system-only or blank conversation has an empty discovery view', () => {
    expect(discoveryView(systemOnly('x').segments)).toEqual([]);
    expect(discoveryView([{ id: 'b', index: 0, speaker: 'customer', text: '   ' }])).toEqual([]);
  });

  it('system-only conversations in the sample are left out instead of failing discovery', async () => {
    const pool = [systemOnly('so1'), systemOnly('so2'), conversation('ok1', BILLING), conversation('ok2', OUTAGE)];
    const outcome = await discoverTaxonomy(pool, mockContext(), { sampleSize: 4 });
    expect(outcome.excludedFromSample).toBe(2);
    expect(outcome.taxonomy.map((t) => t.key)).toEqual(expect.arrayContaining(['billing_dispute', 'service_outage', UNKNOWN_TOPIC]));
  });

  it('a sample with nothing usable makes no model call and yields only "unclassified"', async () => {
    const ctx = mockContext();
    const outcome = await discoverTaxonomy([systemOnly('so3'), systemOnly('so4')], ctx, { sampleSize: 2 });
    expect(outcome).toMatchObject({ excludedFromSample: 2, modelCalls: 0, sampleCoverage: 0 });
    expect(outcome.taxonomy.map((t) => t.key)).toEqual([UNKNOWN_TOPIC]);
    expect(ctx.budget.used.requests).toBe(0);
  });

  it('long turns are cut at grapheme boundaries in the discovery view', () => {
    const text = `${'a'.repeat(1_199)}😀 tail`;
    const view = discoveryView([{ id: 'l', index: 0, speaker: 'customer', text }]);
    expect(view[0]!.text).toBe('a'.repeat(1_199));
  });
});

describe('coverage counts failed extractions in its denominator', () => {
  it('two of four conversations failed: coverage is classified over four, not over two', async () => {
    const convs = [conversation('a1', BILLING), conversation('a2', BILLING), conversation('a3', BILLING), conversation('a4', BILLING)];
    let n = 0;
    const flaky = new MockProvider({
      handlers: {
        ...mockHandlers,
        'extraction.extract': (data, ctx) => {
          // Conversations a3 and a4 always get output the schema rejects.
          const id = (data as { conversation: { id: string } }).conversation.id;
          n++;
          return id === 'a3' || id === 'a4' ? { broken: true } : mockHandlers['extraction.extract']!(data, ctx);
        },
      },
    });
    const result = await analyzeConversations(convs, { provider: flaky, repairAttempts: 0 }, { taxonomy: TAXONOMY, concurrency: 1 });
    expect(n).toBeGreaterThan(0);
    expect(result.failures.map((f) => f.conversationId).sort()).toEqual(['a3', 'a4']);
    expect(result.summary).toMatchObject({ conversations: 2, population: 4, coverage: 0.5 });
  });

  it('aggregate never reports a population smaller than what it analysed', () => {
    const r = { conversationId: 'x', status: 'accepted' as const, topics: [{ key: 'billing_dispute', confidence: 1 }], fields: { sentiment: { status: 'not_mentioned' as const, value: null, review: 'accepted' as const }, resolution: { status: 'not_mentioned' as const, value: null, review: 'accepted' as const } } };
    expect(aggregate([r], [], TAXONOMY, { population: 0 })).toMatchObject({ conversations: 1, population: 1, coverage: 1 });
  });
});
