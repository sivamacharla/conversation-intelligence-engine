/** Small seeded PRNG (mulberry32) so a run's sample can be reproduced from its seed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface StratumReport {
  stratum: string;
  population: number;
  sampled: number;
}

/**
 * Stratified sample: items are grouped by `stratum` and each group gets a share of the sample in
 * proportion to its size (largest-remainder rounding), with at least one item from every group when
 * the sample is large enough to allow it. The places this takes come from the groups furthest above
 * their share, so a larger group never ends up with fewer than a smaller one. Within a group the
 * choice is a seeded shuffle.
 */
export function stratifiedSample<T>(items: readonly T[], size: number, stratum: (item: T) => string, seed: number): { sample: T[]; strata: StratumReport[] } {
  // NaN gave an empty sample reported as NaN items, and 2.5 gave three (N410).
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('the sample size must be a whole number, zero or more');
  if (!Number.isFinite(seed)) throw new RangeError('the seed must be a number');
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = stratum(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const keys = [...groups.keys()].sort();
  const n = Math.min(size, items.length);
  const quota = new Map<string, number>();
  const floorAtOne = n >= keys.length;
  let assigned = 0;
  const remainders: Array<[string, number]> = [];
  const share = new Map<string, number>();
  for (const key of keys) {
    const exact = (groups.get(key)!.length / items.length) * n;
    const base = Math.min(groups.get(key)!.length, Math.max(floorAtOne ? 1 : 0, Math.floor(exact)));
    quota.set(key, base);
    share.set(key, exact);
    assigned += base;
    remainders.push([key, exact - base]);
  }
  remainders.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (let i = 0; assigned < n && i < remainders.length * 4; i++) {
    const key = remainders[i % remainders.length]![0];
    if (quota.get(key)! < groups.get(key)!.length) {
      quota.set(key, quota.get(key)! + 1);
      assigned++;
    }
  }
  while (assigned > n) {
    const key = [...quota.keys()].filter((k) => quota.get(k)! > 1).sort((a, b) => quota.get(b)! - share.get(b)! - (quota.get(a)! - share.get(a)!) || a.localeCompare(b))[0];
    if (!key) break;
    quota.set(key, quota.get(key)! - 1);
    assigned--;
  }
  const random = seededRandom(seed);
  const sample: T[] = [];
  const strata: StratumReport[] = [];
  for (const key of keys) {
    const group = [...groups.get(key)!];
    for (let i = group.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [group[i], group[j]] = [group[j]!, group[i]!];
    }
    const take = quota.get(key)!;
    sample.push(...group.slice(0, take));
    strata.push({ stratum: key, population: group.length, sampled: take });
  }
  return { sample, strata };
}
