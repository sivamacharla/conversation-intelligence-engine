import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compareRates, comparisonWarnings, normalCdf, reversesWithinStrata, wilson } from '../src/stats';

describe('wilson interval', () => {
  it('matches published values', () => {
    // 10 of 50 → [0.1124, 0.3304] (Wilson 95%).
    const w = wilson(10, 50);
    expect(w.rate).toBe(0.2);
    expect(w.low!).toBeCloseTo(0.1124, 3);
    expect(w.high!).toBeCloseTo(0.3304, 3);
    // 0 of 10 → [0, 0.2775]; 10 of 10 → [0.7225, 1].
    expect(wilson(0, 10).low).toBe(0);
    expect(wilson(0, 10).high!).toBeCloseTo(0.2775, 3);
    expect(wilson(10, 10).low!).toBeCloseTo(0.7225, 3);
  });

  it('has no rate for an empty denominator and flags insufficient support', () => {
    expect(wilson(0, 0)).toMatchObject({ rate: null, low: null, high: null, sufficient: false });
    expect(wilson(3, 9, 10).sufficient).toBe(false);
    expect(wilson(3, 10, 10).sufficient).toBe(true);
  });

  it('rejects impossible counts', () => {
    for (const [k, n] of [[-1, 5], [6, 5], [1.5, 5], [1, Number.NaN]] as const) expect(() => wilson(k, n)).toThrow(RangeError);
  });

  it('property: the interval contains the rate and stays within [0, 1]', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }).chain((n) => fc.tuple(fc.integer({ min: 0, max: n }), fc.constant(n))), ([k, n]) => {
        const w = wilson(k, n);
        expect(w.low!).toBeGreaterThanOrEqual(0);
        expect(w.high!).toBeLessThanOrEqual(1);
        expect(w.low!).toBeLessThanOrEqual(w.rate! + 1e-12);
        expect(w.high!).toBeGreaterThanOrEqual(w.rate! - 1e-12);
      }),
    );
  });
});

describe('comparing rates', () => {
  it('normal CDF matches reference points', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 4);
    expect(normalCdf(-1.96)).toBeCloseTo(0.025, 4);
  });

  it('a clear difference is significant; a small one on small groups is not', () => {
    const big = compareRates(wilson(300, 1000, 30), wilson(200, 1000, 30));
    expect(big.difference!).toBeCloseTo(0.1, 10);
    expect(big.significant).toBe(true);
    expect(big.pValue!).toBeLessThan(0.001);
    const small = compareRates(wilson(4, 10, 3), wilson(3, 10, 3));
    expect(small.significant).toBe(false);
    expect(small.pValue!).toBeGreaterThan(0.5);
  });

  it('groups below minimum support are never significant, however large the gap', () => {
    expect(compareRates(wilson(9, 9, 10), wilson(0, 9, 10)).significant).toBe(false);
  });

  it('warns about unequal group sizes, insufficient support and non-significant gaps', () => {
    const a = wilson(80, 100, 30);
    const b = wilson(9, 10, 30);
    expect(comparisonWarnings(a, b, compareRates(a, b))).toEqual(['below_minimum_support', 'unequal_group_sizes', 'difference_not_significant']);
  });

  it("detects Simpson's paradox: the overall gap reverses within every stratum", () => {
    // Classic kidney-stone shape: group A is better within each stratum but worse overall,
    // because A handled mostly the hard stratum.
    const strata = [
      { stratum: 'small', a: { k: 81, n: 87 }, b: { k: 234, n: 270 } },
      { stratum: 'large', a: { k: 192, n: 263 }, b: { k: 55, n: 80 } },
    ];
    const A = wilson(81 + 192, 87 + 263);
    const B = wilson(234 + 55, 270 + 80);
    expect(A.rate!).toBeLessThan(B.rate!);
    expect(reversesWithinStrata(strata)).toBe(true);
    expect(comparisonWarnings(A, B, compareRates(A, B), strata)).toContain('reverses_within_strata');
    expect(reversesWithinStrata([{ stratum: 'x', a: { k: 9, n: 10 }, b: { k: 1, n: 10 } }])).toBe(false);
  });
});
