/**
 * Statistics for analytics answers. Inputs are exact integer counts from SQL; outputs are
 * deterministic. 95% intervals by default. These are standard methods (Wilson score interval,
 * Newcombe's hybrid interval for a difference, the pooled two-proportion z-test); they assume
 * independent conversations and say nothing about sampling bias in what was uploaded.
 */

export const Z95 = 1.959963984540054;

export interface RateEstimate {
  numerator: number;
  denominator: number;
  /** null when the denominator is 0. */
  rate: number | null;
  low: number | null;
  high: number | null;
  /** The denominator reaches the minimum support. Below it, a rate is shown but not compared or ranked. */
  sufficient: boolean;
}

function assertCounts(k: number, n: number): void {
  if (!Number.isSafeInteger(k) || !Number.isSafeInteger(n) || k < 0 || n < 0 || k > n) throw new RangeError(`invalid counts ${k}/${n}`);
}

/** Wilson score interval: well behaved for small n and for rates near 0 or 1. */
export function wilson(k: number, n: number, minSupport = 1, z = Z95): RateEstimate {
  assertCounts(k, n);
  if (n === 0) return { numerator: 0, denominator: 0, rate: null, low: null, high: null, sufficient: false };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { numerator: k, denominator: n, rate: p, low: Math.max(0, centre - half), high: Math.min(1, centre + half), sufficient: n >= minSupport };
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 erf approximation; absolute error below 1.5e-7). */
export function normalCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x / Math.SQRT2));
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-((x / Math.SQRT2) ** 2));
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

export interface RateDifference {
  /** rate(a) - rate(b); null if either denominator is 0. */
  difference: number | null;
  low: number | null;
  high: number | null;
  /** Two-sided p-value of the pooled two-proportion z-test. */
  pValue: number | null;
  /** p-value adjusted for every comparison made together (Holm); equals pValue for a single comparison. */
  adjustedPValue?: number | null;
  /** The interval excludes 0 and both groups reach the minimum support. In a family, the adjusted p-value must also be below 0.05. */
  significant: boolean;
}

/** Difference of two independent proportions with Newcombe's hybrid score interval. */
export function compareRates(a: RateEstimate, b: RateEstimate, z = Z95): RateDifference {
  if (!a.denominator || !b.denominator || a.rate === null || b.rate === null) return { difference: null, low: null, high: null, pValue: null, significant: false };
  const d = a.rate - b.rate;
  const low = d - Math.sqrt((a.rate - a.low!) ** 2 + (b.high! - b.rate) ** 2);
  const high = d + Math.sqrt((a.high! - a.rate) ** 2 + (b.rate - b.low!) ** 2);
  const pooled = (a.numerator + b.numerator) / (a.denominator + b.denominator);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.denominator + 1 / b.denominator));
  const pValue = se === 0 ? (d === 0 ? 1 : 0) : 2 * (1 - normalCdf(Math.abs(d) / se));
  return { difference: d, low, high, pValue: Math.min(1, Math.max(0, pValue)), significant: a.sufficient && b.sufficient && (low > 0 || high < 0) && z > 0 };
}

export const ALPHA = 0.05;

/**
 * Holm's step-down correction for a family of comparisons that are read together (R314). Testing 20
 * unchanged topics at 5% each finds a "significant" one about 64% of the time; after the
 * correction the chance of any false finding in the family stays at most 5%. Comparisons without a
 * p-value are left out of the family.
 */
export function holmAdjust(pValues: ReadonlyArray<number | null>): Array<number | null> {
  const order = pValues.flatMap((p, i) => (p === null ? [] : [{ p, i }])).sort((a, b) => a.p - b.p);
  const out: Array<number | null> = pValues.map(() => null);
  let running = 0;
  order.forEach(({ p, i }, rank) => {
    running = Math.max(running, Math.min(1, (order.length - rank) * p));
    out[i] = running;
  });
  return out;
}

/** Applies holmAdjust to differences: `significant` survives only below the adjusted threshold. */
export function holmSignificant<T extends RateDifference>(family: readonly T[]): T[] {
  const adjusted = holmAdjust(family.map((d) => d.pValue));
  return family.map((d, i) => ({ ...d, adjustedPValue: adjusted[i]!, significant: d.significant && adjusted[i] !== null && adjusted[i]! < ALPHA }));
}

export type ComparisonWarning =
  | 'below_minimum_support'
  | 'unequal_group_sizes'
  | 'difference_not_significant'
  | 'reverses_within_strata';

export interface StratumCounts {
  stratum: string;
  a: { k: number; n: number };
  b: { k: number; n: number };
}

/**
 * Simpson's paradox check: the overall difference between two groups points one way while the
 * comparison within strata (for example within each product) points the other way for a majority
 * of the comparable population. Then the overall gap comes from the groups' different mix, not
 * from the groups themselves.
 */
export function reversesWithinStrata(strata: StratumCounts[]): boolean {
  const total = (pick: 'a' | 'b') => strata.reduce((acc, s) => ({ k: acc.k + s[pick].k, n: acc.n + s[pick].n }), { k: 0, n: 0 });
  const A = total('a');
  const B = total('b');
  if (!A.n || !B.n) return false;
  const overall = Math.sign(A.k / A.n - B.k / B.n);
  if (overall === 0) return false;
  let against = 0;
  let comparable = 0;
  for (const s of strata) {
    if (!s.a.n || !s.b.n) continue;
    const weight = s.a.n + s.b.n;
    comparable += weight;
    if (Math.sign(s.a.k / s.a.n - s.b.k / s.b.n) === -overall) against += weight;
  }
  return comparable > 0 && against / comparable > 0.5;
}

/** Why a comparison between two groups could mislead. Empty means it is safe to state. */
export function comparisonWarnings(a: RateEstimate, b: RateEstimate, diff: RateDifference, strata?: StratumCounts[]): ComparisonWarning[] {
  const warnings: ComparisonWarning[] = [];
  if (!a.sufficient || !b.sufficient) warnings.push('below_minimum_support');
  const small = Math.min(a.denominator, b.denominator);
  const large = Math.max(a.denominator, b.denominator);
  if (small > 0 && large / small >= 5) warnings.push('unequal_group_sizes');
  if (!diff.significant) warnings.push('difference_not_significant');
  if (strata && reversesWithinStrata(strata)) warnings.push('reverses_within_strata');
  return warnings;
}
