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
  /** Deterministic: the topic's count at least doubled between the halves of the window, with at least 5 in the later half. */
  emerging: boolean;
}

export interface AnalysisSummary {
  conversations: number;
  accepted: number;
  needsReview: number;
  coverage: number;
  window: { from: string; to: string } | null;
  topics: TopicSummary[];
}

/** What aggregation reads from an extraction (stored rows provide exactly this). */
export type AggregateRecord = Pick<ExtractionRecord, 'conversationId' | 'status' | 'topics'> & {
  fields: Record<'sentiment' | 'resolution', Pick<FieldResult, 'status' | 'value' | 'review'>>;
};

/** Counts use each conversation's primary (first) topic, so shares add up to 1. */
export function aggregate(records: AggregateRecord[], meta: ConversationMeta[], taxonomy: TaxonomyTopic[]): AnalysisSummary {
  const metaById = new Map(meta.map((m) => [m.conversationId, m]));
  const times = meta.map((m) => Date.parse(m.startedAt)).filter(Number.isFinite).sort((a, b) => a - b);
  const window = times.length ? { from: new Date(times[0]!).toISOString(), to: new Date(times.at(-1)!).toISOString() } : null;
  const midpoint = times.length ? times[0]! + (times.at(-1)! - times[0]!) / 2 : 0;
  const labels = new Map(taxonomy.map((t) => [t.key, t.label]));
  labels.set(UNKNOWN_TOPIC, labels.get(UNKNOWN_TOPIC) ?? 'Unclassified');
  const topics = new Map<string, TopicSummary>();
  const bump = (bag: Record<string, number>, key: string | null | undefined) => {
    const k = key ?? 'unknown';
    bag[k] = (bag[k] ?? 0) + 1;
  };
  for (const r of records) {
    const key = r.topics[0]?.key ?? UNKNOWN_TOPIC;
    let t = topics.get(key);
    if (!t) {
      t = { key, label: labels.get(key) ?? key, conversations: 0, share: 0, needsReview: 0, byProduct: {}, byRegion: {}, sentiment: {}, resolution: {}, firstHalf: 0, secondHalf: 0, emerging: false };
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
  for (const t of topics.values()) {
    t.share = total ? t.conversations / total : 0;
    t.emerging = t.key !== UNKNOWN_TOPIC && t.secondHalf >= 5 && t.secondHalf >= 2 * Math.max(1, t.firstHalf);
  }
  const classified = records.filter((r) => (r.topics[0]?.key ?? UNKNOWN_TOPIC) !== UNKNOWN_TOPIC).length;
  return {
    conversations: total,
    accepted: records.filter((r) => r.status === 'accepted').length,
    needsReview: records.filter((r) => r.status === 'needs_review').length,
    coverage: total ? classified / total : 0,
    window,
    topics: [...topics.values()].sort((a, b) => b.conversations - a.conversations || a.key.localeCompare(b.key)),
  };
}
