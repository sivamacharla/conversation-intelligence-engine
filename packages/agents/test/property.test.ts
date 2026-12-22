import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildMessages, checkEvidence, fitConversation, stratifiedSample, type SegmentView } from '../src';
import { DATA_END, DATA_START } from '@cie/providers';

const RUNS = Number(process.env.CIE_FUZZ_RUNS ?? 200);
const params = { numRuns: RUNS };
const text = fc.string({ unit: fc.constantFrom('a', 'b', ' ', '.', '😕', 'é', '\u0301', '中', '\n'), minLength: 1, maxLength: 80 });

describe('property: evidence checks', () => {
  it('accepted evidence is always an exact, whole-character slice of its own segment', async () => {
    await fc.assert(
      fc.property(text, fc.nat(100), fc.nat(100), fc.option(text, { nil: undefined }), (t, a, b, other) => {
        const segment: SegmentView = { id: 's', index: 0, speaker: 'customer', text: t };
        const start = Math.min(a, b);
        const end = Math.max(a, b);
        const quote = other ?? t.slice(start, end);
        const check = checkEvidence({ segmentId: 's', start, end, quote: quote || 'x' }, new Map([['s', segment]]));
        if (check.ok) {
          expect(t.slice(check.evidence.start, check.evidence.end)).toBe(check.evidence.quote);
          for (const i of [check.evidence.start, check.evidence.end]) {
            const hi = t.charCodeAt(i - 1);
            const lo = t.charCodeAt(i);
            expect(hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff).toBe(false);
          }
        }
        expect(checkEvidence({ segmentId: 'elsewhere', start, end, quote: quote || 'x' }, new Map([['s', segment]])).ok).toBe(false);
      }),
      params,
    );
  });
});

describe('property: prompt data block', () => {
  it('no data value can open or close the data block', async () => {
    const hostile = fc.string({ unit: fc.constantFrom('<', '>', 'D', 'A', 'T', '"', '\\', 'u', '0', '3', 'c', '\n'), maxLength: 60 });
    await fc.assert(
      fc.property(fc.array(fc.oneof(hostile, fc.constant(DATA_START), fc.constant(DATA_END)), { maxLength: 6 }), (values) => {
        const user = buildMessages('s', 't', { values })[1]!.content;
        expect(user.split(DATA_START)).toHaveLength(2);
        expect(user.split(DATA_END)).toHaveLength(2);
        const data = JSON.parse(user.slice(user.indexOf(DATA_START) + DATA_START.length, user.lastIndexOf(DATA_END))) as { values: string[] };
        expect(data.values).toEqual(values);
      }),
      params,
    );
  });
});

describe('property: stratified sampling', () => {
  it('returns min(n, total) distinct input items, covers every stratum when n allows, stays proportional', async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 8 }), fc.integer({ min: 0, max: 150 }), fc.nat(), (sizes, n, seed) => {
        const items = sizes.flatMap((size, g) => Array.from({ length: size }, (_, i) => ({ g: `g${g}`, i })));
        const { sample, strata } = stratifiedSample(items, n, (x) => x.g, seed);
        expect(sample).toHaveLength(Math.min(n, items.length));
        expect(new Set(sample).size).toBe(sample.length);
        for (const s of sample) expect(items).toContain(s);
        if (n >= sizes.length) for (const s of strata) expect(s.sampled).toBeGreaterThanOrEqual(1);
        for (const s of strata) {
          expect(s.sampled).toBeLessThanOrEqual(s.population);
          const exact = (s.population / items.length) * Math.min(n, items.length);
          expect(Math.abs(s.sampled - exact)).toBeLessThanOrEqual(Math.max(1.5, sizes.length));
        }
      }),
      params,
    );
  });
});

describe('property: fitting long conversations', () => {
  it('keeps whole segments in order, within budget unless one segment alone exceeds it', async () => {
    await fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 300 }), { minLength: 1, maxLength: 60 }), fc.integer({ min: 50, max: 2_000 }), (texts, budget) => {
        const segments = texts.map((t, i) => ({ id: `s${i}`, index: i, speaker: 'customer' as const, text: t }));
        const { view, truncated } = fitConversation({ id: 'c', product: null, region: null, startedAt: '2026-10-01T00:00:00Z', segments }, budget);
        const total = texts.reduce((n, t) => n + t.length, 0);
        expect(truncated).toBe(total > budget);
        const indexes = view.segments.map((s) => s.index);
        expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
        for (const s of view.segments) expect(s).toBe(segments[s.index]);
        const kept = view.segments.reduce((n, s) => n + s.text.length, 0);
        if (view.segments.length > 1 || total <= budget) expect(kept).toBeLessThanOrEqual(Math.max(budget, total <= budget ? total : 0));
      }),
      params,
    );
  });
});
