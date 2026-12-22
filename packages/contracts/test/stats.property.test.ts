import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compareRates, normalCdf, reversesWithinStrata, wilson } from '../src/stats';

const runs = Number(process.env.CIE_FUZZ_RUNS ?? 300);
const counts = fc.integer({ min: 0, max: 5_000 }).chain((n) => fc.tuple(fc.integer({ min: 0, max: n }), fc.constant(n)));

describe('statistics: properties', () => {
  it('comparing A with B is the mirror of comparing B with A', async () => {
    await fc.assert(
      fc.asyncProperty(counts, counts, async ([ka, na], [kb, nb]) => {
        const a = wilson(ka, na, 10);
        const b = wilson(kb, nb, 10);
        const ab = compareRates(a, b);
        const ba = compareRates(b, a);
        expect(ab.significant).toBe(ba.significant);
        if (ab.difference === null) {
          expect(ba.difference).toBeNull();
          return;
        }
        expect(ab.difference).toBeCloseTo(-ba.difference!, 12);
        expect(ab.pValue).toBeCloseTo(ba.pValue!, 12);
        expect(ab.low!).toBeCloseTo(-ba.high!, 12);
      }),
      { numRuns: runs },
    );
  });

  it('p-values are probabilities, the difference lies in its interval, and thin groups are never significant', async () => {
    await fc.assert(
      fc.asyncProperty(counts, counts, fc.integer({ min: 1, max: 200 }), async ([ka, na], [kb, nb], minSupport) => {
        const a = wilson(ka, na, minSupport);
        const b = wilson(kb, nb, minSupport);
        const d = compareRates(a, b);
        if (d.pValue !== null) {
          expect(d.pValue).toBeGreaterThanOrEqual(0);
          expect(d.pValue).toBeLessThanOrEqual(1);
        }
        if (d.difference !== null) {
          expect(d.low!).toBeLessThanOrEqual(d.difference + 1e-12);
          expect(d.high!).toBeGreaterThanOrEqual(d.difference - 1e-12);
        }
        if (!a.sufficient || !b.sufficient) expect(d.significant).toBe(false);
        // Not vacuous: two groups with data always get a difference and its interval.
        else expect([d.difference, d.low, d.high]).not.toContain(null);
      }),
      { numRuns: runs },
    );
  });

  it('more data at the same rate gives a narrower interval', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 99 }), fc.integer({ min: 1, max: 50 }), async (percent, scale) => {
        const small = wilson(percent, 100);
        const large = wilson(percent * (scale + 1), 100 * (scale + 1));
        expect(large.high! - large.low!).toBeLessThan(small.high! - small.low!);
      }),
      { numRuns: runs },
    );
  });

  it('the normal CDF is monotone and symmetric', async () => {
    await fc.assert(
      fc.asyncProperty(fc.double({ min: -8, max: 8, noNaN: true }), fc.double({ min: 0, max: 4, noNaN: true }), async (x, step) => {
        expect(normalCdf(x + step)).toBeGreaterThanOrEqual(normalCdf(x) - 1e-12);
        expect(normalCdf(x) + normalCdf(-x)).toBeCloseTo(1, 6);
      }),
      { numRuns: runs },
    );
  });

  it('one stratum can never reverse itself', async () => {
    await fc.assert(
      fc.asyncProperty(counts, counts, async ([ka, na], [kb, nb]) => {
        expect(reversesWithinStrata([{ stratum: 'only', a: { k: ka, n: na }, b: { k: kb, n: nb } }])).toBe(false);
      }),
      { numRuns: runs },
    );
  });
});
