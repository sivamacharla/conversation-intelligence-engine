import { compareRates, countBag, holmSignificant, wilson } from '@cie/contracts';
import type { FieldResult } from './agents/extraction';
import type { ExtractionRecord } from './loop';
import { UNKNOWN_TOPIC, type TaxonomyTopic } from './schemas';

export interface ConversationMeta {
  conversationId: string;
  startedAt: string;
  product: string | null;
  region: string | null;
}

export interface TopicSummary {
  key: string;
  label: string;
  conversations: number;
  share: number;
  needsReview: number;
  byProduct: Record<string, number>;
  byRegion: Record<string, number>;
  sentiment: Record<string, number>;
  resolution: Record<string, number>;
  firstHalf: number;
  secondHalf: number;
  /**
   * The topic's *share* of analysed conversations rose significantly from the first half of the
   * window to the second, with enough conversations in both. More uploads alone never set it (M316).
   */
  emerging: boolean;
}

/** Halves of a window shorter than this are not compared: identical or near-identical timestamps say nothing about change (E03). */
export const MIN_TREND_WINDOW_MS = 24 * 3_600_000;

export interface AnalysisSummary {
  /** Conversations with a stored extraction. Topic shares use this denominator. */
  conversations: number;
  /** Every conversation in scope, including those whose extraction failed. Coverage uses this denominator. */
  population: number;
  accepted: number;
  needsReview: number;
  coverage: number;
  window: { from: string; to: string } | null;
  /** The window spans at least a day and both halves have conversations. */
  trendAvailable: boolean;
  topics: TopicSummary[];
}

/** Each half needs this many conversations, and the topic this many in the later half, before a rise is called. */
const MIN_HALF = 10;

/** What aggregation reads from an extraction (stored rows provide exactly this). */
export type AggregateRecord = Pick<ExtractionRecord, 'conversationId' | 'status'> & {
  topics: Array<Pick<ExtractionRecord['topics'][number], 'key' | 'confidence'>>;
  fields: Record<'sentiment' | 'resolution', Pick<FieldResult, 'status' | 'value' | 'review'>>;
};

/**
 * Counts use each conversation's primary (first) topic, so shares of analysed conversations add up
 * to 1. Coverage is classified conversations over the whole population in scope: a failed
 * extraction counts against it instead of quietly leaving the denominator.
 */
export function aggregate(records: AggregateRecord[], meta: ConversationMeta[], taxonomy: TaxonomyTopic[], options: { population?: number } = {}): AnalysisSummary {
  const metaById = new Map(meta.map((m) => [m.conversationId, m]));
  const times = meta.map((m) => Date.parse(m.startedAt)).filter(Number.isFinite).sort((a, b) => a - b);
  const window = times.length ? { from: new Date(times[0]!).toISOString(), to: new Date(times.at(-1)!).toISOString() } : null;
  const midpoint = times.length ? times[0]! + (times.at(-1)! - times[0]!) / 2 : 0;
  const labels = new Map(taxonomy.map((t) => [t.key, t.label]));
  labels.set(UNKNOWN_TOPIC, labels.get(UNKNOWN_TOPIC) ?? 'Unclassified');
  const topics = new Map<string, TopicSummary>();
  // Null-prototype bags: a value such as "constructor" or "__proto__" is an ordinary key (E01, E02).
  const bump = (bag: Record<string, number>, key: string | null | undefined) => {
    const k = key ?? 'unknown';
    bag[k] = (bag[k] ?? 0) + 1;
  };
  for (const r of records) {
    const key = r.topics[0]?.key ?? UNKNOWN_TOPIC;
    let t = topics.get(key);
    if (!t) {
      t = { key, label: labels.get(key) ?? key, conversations: 0, share: 0, needsReview: 0, byProduct: countBag(), byRegion: countBag(), sentiment: countBag(), resolution: countBag(), firstHalf: 0, secondHalf: 0, emerging: false };
      topics.set(key, t);
    }
    const m = metaById.get(r.conversationId);
    t.conversations++;
    if (r.status === 'needs_review') t.needsReview++;
    bump(t.byProduct, m?.product);
    bump(t.byRegion, m?.region);
    const sentiment = r.fields.sentiment;
    bump(t.sentiment, sentiment.status === 'present' && sentiment.review === 'accepted' ? sentiment.value : 'unverified');
    const resolution = r.fields.resolution;
    bump(t.resolution, resolution.status === 'present' && resolution.review === 'accepted' ? resolution.value : 'unverified');
    const at = m ? Date.parse(m.startedAt) : Number.NaN;
    if (Number.isFinite(at)) {
      if (at < midpoint) t.firstHalf++;
      else t.secondHalf++;
    }
  }
  const total = records.length;
  const span = times.length ? times.at(-1)! - times[0]! : 0;
  const trendAvailable = span >= MIN_TREND_WINDOW_MS && times.some((x) => x < midpoint) && times.some((x) => x >= midpoint);
  const halves = [...topics.values()].reduce((n, t) => ({ first: n.first + t.firstHalf, second: n.second + t.secondHalf }), { first: 0, second: 0 });
  const tested = [...topics.values()].filter((t) => t.key !== UNKNOWN_TOPIC);
  const rises = holmSignificant(tested.map((t) => compareRates(wilson(t.secondHalf, halves.second, MIN_HALF), wilson(t.firstHalf, halves.first, MIN_HALF))));
  for (const t of topics.values()) t.share = total ? t.conversations / total : 0;
  tested.forEach((t, i) => {
    t.emerging = trendAvailable && t.secondHalf >= 5 && rises[i]!.significant && (rises[i]!.difference ?? 0) > 0;
  });
  const classified = records.filter((r) => (r.topics[0]?.key ?? UNKNOWN_TOPIC) !== UNKNOWN_TOPIC).length;
  const population = Math.max(options.population ?? meta.length, total);
  return {
    conversations: total,
    population,
    accepted: records.filter((r) => r.status === 'accepted').length,
    needsReview: records.filter((r) => r.status === 'needs_review').length,
    coverage: population ? classified / population : 0,
    window,
    trendAvailable,
    topics: [...topics.values()].sort((a, b) => b.conversations - a.conversations || a.key.localeCompare(b.key)),
  };
}
