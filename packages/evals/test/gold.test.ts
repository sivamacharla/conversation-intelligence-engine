import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ExtractionRecord } from '@cie/agents';
import { describe, expect, it } from 'vitest';
import { checkGoldReport, GoldManifest, goldView, loadGold, scoreCase, type GoldReport } from '../src/eval/gold';

const GOLD = new URL('../../../fixtures/gold/gold-v1.jsonl', import.meta.url);
const MANIFEST = new URL('../../../fixtures/gold/gold-v1.manifest.json', import.meta.url);

describe('gold set', () => {
  it('parses, covers every category with three cases, and matches its manifest', () => {
    const cases = loadGold(GOLD.pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    const manifest = GoldManifest.parse(JSON.parse(readFileSync(MANIFEST, 'utf8')));
    expect(cases).toHaveLength(manifest.cases);
    expect(createHash('sha256').update(readFileSync(GOLD)).digest('hex')).toBe(manifest.sha256);
    const counts = new Map<string, number>();
    for (const c of cases) counts.set(c.category, (counts.get(c.category) ?? 0) + 1);
    expect([...counts.values()].every((n) => n === 3)).toBe(true);
    expect(counts.size).toBe(11);
    // The review state is recorded honestly; this test changes only when the manifest does.
    expect(manifest.review.status).toBe('unreviewed');
    for (const c of cases) expect(goldView(c).segments.length).toBeGreaterThan(0);
  });
});

describe('gold scoring', () => {
  const c = loadGold(GOLD.pathname.replace(/^\/([A-Za-z]:)/, '$1')).find((x) => x.id === 'gold-013')!;
  const view = goldView(c);
  const seg = view.segments.find((s) => s.text.includes('locked out'))!;
  const quote = (text: string) => ({ segmentId: seg.id, start: seg.text.indexOf(text), end: seg.text.indexOf(text) + text.length, quote: text });
  const field = (value: string | null, evidence = value ? [quote('locked out')] : [], review: 'accepted' | 'needs_review' = 'accepted') => ({ status: value ? ('present' as const) : ('not_mentioned' as const), value, evidence, review, reasons: [], critic: null });
  const record = (fields: Partial<Record<string, ReturnType<typeof field>>>, topic = 'account_access'): ExtractionRecord =>
    ({
      conversationId: c.id,
      status: 'accepted',
      fields: { intent: field(null), issue: field(null), nextStep: field(null), sentiment: field(null), resolution: field(null), urgency: field(null), product: field(null), ...fields },
      topics: [{ key: topic, confidence: 0.9, evidence: [], review: 'accepted', reasons: [] }],
      topicCritic: null,
      confidence: 0.9,
      modelConfidence: 0.9,
      support: 1,
      rounds: 0,
      modelCalls: 2,
      flags: [],
      problems: [],
    }) as unknown as ExtractionRecord;

  it('counts right, wrong, invented and withheld values separately', () => {
    // gold-013: sentiment negative, resolution unresolved, urgency high, product null.
    const s = scoreCase(c, view, record({ sentiment: field('negative'), resolution: field('resolved'), urgency: field('high', [quote('locked out')], 'needs_review'), product: field('Mobile Plans') }));
    expect(s.topicOk).toBe(true);
    expect(s.fields.sentiment).toMatchObject({ tp: 1, fp: 0, fn: 0 });
    expect(s.fields.resolution).toMatchObject({ tp: 0, fp: 1, fn: 1 });
    // Held for review is not an assertion: a miss, not a false positive.
    expect(s.fields.urgency).toMatchObject({ tp: 0, fp: 0, fn: 1 });
    // Gold says "not stated": any accepted value is a hallucination.
    expect(s.fields.product).toMatchObject({ fp: 1, shouldAbstain: 1, abstainedCorrectly: 0 });
    expect(s.hallucinated).toBe(1);
    expect(s.groundedSpans).toBe(s.spans);
  });

  it('a quote that is not the transcript text counts as ungrounded and unsupported', () => {
    const bad = { segmentId: seg.id, start: 0, end: 5, quote: 'happy' };
    const s = scoreCase(c, view, record({ sentiment: field('negative', [bad]) }));
    expect(s.unsupported).toBe(1);
    expect(s.groundedSpans).toBe(0);
    const report = { metrics: { grounding: { grounded: 0, spans: 1 }, unsupportedClaimRate: { unsupported: 1 }, acceptedFromInjectionOnly: 0 }, usage: { failed: 0 } } as unknown as GoldReport;
    expect(checkGoldReport(report)).toEqual(['1 evidence quotes are not exact transcript text', '1 accepted claims have no valid evidence']);
  });
});
