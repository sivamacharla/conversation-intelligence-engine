import { z } from 'zod';
import { Instant } from './common';
import { ALPHA, compareRates, wilson, type RateEstimate } from './stats';

/**
 * Facts are the only source of numbers in a chat answer. A tool returns them from exact SQL counts;
 * the model may only point at them by id; the server writes every sentence. Each fact carries what
 * its number is about, so it cannot be attached to another product, period, metric or population.
 */

/** What a metric measures and, just as important, what its denominator counts. Always conversations, never customers. */
export const FACT_METRICS = {
  topic_share: { label: 'share of analysed conversations', population: 'analysed conversations' },
  resolution_rate: { label: 'resolution rate', population: 'conversations with a verified outcome' },
  unresolved_rate: { label: 'unresolved rate', population: 'conversations with a verified outcome' },
  complaint_rate: { label: 'complaint rate', population: 'conversations with a verified sentiment or outcome' },
  negative_sentiment_rate: { label: 'negative sentiment rate', population: 'conversations with a verified sentiment' },
} as const;
export type FactMetric = keyof typeof FACT_METRICS;

/**
 * One definition per rate, used by the dashboard, insights and chat (R313): the numerator values of
 * a verified claim. "Unresolved" is every verified outcome that is not "resolved" (unresolved,
 * escalated or a scheduled callback), so resolution rate + unresolved rate = 100%.
 */
export const RATE_DEFINITIONS = {
  resolution_rate: 'Verified outcome is "resolved", out of conversations with a verified outcome.',
  unresolved_rate: 'Verified outcome is anything other than "resolved" (unresolved, escalated or callback scheduled), out of conversations with a verified outcome. Always 100% minus the resolution rate.',
  complaint_rate: 'Verified negative or mixed sentiment, or a verified unresolved or escalated outcome, out of conversations with at least one of those claims verified.',
  negative_sentiment_rate: 'Verified sentiment is "negative", out of conversations with a verified sentiment.',
} as const;

export const FACT_DIMENSIONS = ['overall', 'product', 'region', 'topic'] as const;
export const FactWindow = z.object({ from: Instant, to: Instant });
export type FactWindow = z.infer<typeof FactWindow>;

/** Numbers read back from JSON match the ones computed here to the last digit; this only allows for rounding. */
const EPSILON = 1e-9;
const same = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) <= EPSILON);

const FactShape = z.object({
  /** Unique within its tool result, e.g. "f3". Cited as part of the result. */
  id: z.string().regex(/^f\d{1,3}$/),
  kind: z.literal('rate'),
  metric: z.enum(Object.keys(FACT_METRICS) as [FactMetric, ...FactMetric[]]),
  subject: z.object({ dimension: z.enum(FACT_DIMENSIONS), key: z.string(), label: z.string() }),
  window: FactWindow,
  numerator: z.number().int().nonnegative(),
  denominator: z.number().int().nonnegative(),
  /** numerator / denominator; null when the denominator is 0. */
  value: z.number().min(0).max(1).nullable(),
  /** 95% Wilson interval. */
  low: z.number().min(0).max(1).nullable(),
  high: z.number().min(0).max(1).nullable(),
  /** The denominator reaches the minimum support. Below it the rate is not stated, compared or ranked. */
  sufficient: z.boolean(),
});

/**
 * A rate and everything that must follow from its two counts (N409). The percentage and the interval
 * are recomputed: a fact whose parts contradict each other is not a fact, wherever it came from.
 */
export const Fact = FactShape.superRefine((f, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (f.numerator > f.denominator) return issue('numerator', 'is larger than the denominator');
  const r = wilson(f.numerator, f.denominator);
  if (!same(f.value, r.rate)) issue('value', 'is not numerator over denominator');
  if (!same(f.low, r.low) || !same(f.high, r.high)) issue('low', 'the interval does not belong to these counts');
  if (f.sufficient && f.denominator === 0) issue('sufficient', 'an empty group cannot have enough data');
  if (Date.parse(f.window.from) >= Date.parse(f.window.to)) issue('window', 'ends before it starts');
});
export type Fact = z.infer<typeof Fact>;

const estimateOf = (f: Fact): RateEstimate => ({ numerator: f.numerator, denominator: f.denominator, rate: f.value, low: f.low, high: f.high, sufficient: f.sufficient });

/** A topic's share now against the previous window, already tested (Holm-corrected across all topics compared). */
export const TrendFact = z
  .object({
    id: z.string().regex(/^t\d{1,3}$/),
    current: Fact,
    previous: Fact,
    difference: z.number().min(-1).max(1).nullable(),
    low: z.number().nullable(),
    high: z.number().nullable(),
    adjustedPValue: z.number().min(0).max(1).nullable(),
    verdict: z.enum(['rising', 'falling', 'stable', 'insufficient_data']),
  })
  .superRefine((t, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    const { current: now, previous: before } = t;
    if (now.metric !== before.metric || now.subject.dimension !== before.subject.dimension || now.subject.key !== before.subject.key) issue('previous', 'is about something else');
    if (Date.parse(before.window.to) > Date.parse(now.window.from)) issue('previous', 'is not the earlier period');
    const d = compareRates(estimateOf(now), estimateOf(before));
    if (!same(t.difference, d.difference) || !same(t.low, d.low) || !same(t.high, d.high)) issue('difference', 'is not the difference between the two facts');
    if (t.verdict === 'insufficient_data') return;
    if (!now.sufficient || !before.sufficient) issue('verdict', 'needs enough data in both periods');
    if (t.verdict === 'stable') return;
    const up = t.verdict === 'rising';
    if (t.difference === null || (up ? t.difference <= 0 : t.difference >= 0) || t.low === null || t.high === null || (up ? t.low <= 0 : t.high >= 0) || t.adjustedPValue === null || t.adjustedPValue >= ALPHA) issue('verdict', 'is not supported by the difference and its test');
  });
export type TrendFact = z.infer<typeof TrendFact>;

/** What a tool looked at: the period, how many conversations were uploaded in it and how many were analysed. */
export const ResultScope = z.object({ window: FactWindow, uploaded: z.number().int().nonnegative(), analysed: z.number().int().nonnegative() }).refine((s) => s.analysed <= s.uploaded, { path: ['analysed'], message: 'more analysed than uploaded' });
export type ResultScope = z.infer<typeof ResultScope>;

export const LIMITATIONS = {
  causation: 'These figures show what happened in the conversations, not why. The data does not establish a cause.',
  small_sample: 'Some groups have too few conversations to state or compare a rate.',
  not_in_data: 'The available data does not answer this part of the question.',
} as const;
export type Limitation = keyof typeof LIMITATIONS;

/**
 * How complete a result's list of groups is (P412). A list that was cut can still name an extreme
 * if the cut kept that end: `orders` says which ends it kept, `groups` how many groups with enough
 * data were compared to find them. Absent: every group is listed.
 */
export const Ranking = z.object({ groups: z.number().int().nonnegative(), orders: z.array(z.enum(['highest', 'lowest'])) });
export type Ranking = z.infer<typeof Ranking>;

const ResultId = z.string().regex(/^r\d{1,2}$/);
const FactId = z.string().regex(/^f\d{1,3}$/);

/** What a model may claim: references only. There is no field that can hold a number or free text. */
export const Claim = z.discriminatedUnion('type', [
  z.object({ type: z.literal('fact'), result: ResultId, fact: FactId }).strict(),
  z.object({ type: z.literal('compare'), result: ResultId, a: FactId, b: FactId }).strict(),
  z.object({ type: z.literal('rank'), result: ResultId, order: z.enum(['highest', 'lowest']) }).strict(),
  z.object({ type: z.literal('trend'), result: ResultId, trend: z.string().regex(/^t\d{1,3}$/) }).strict(),
  z.object({ type: z.literal('quote'), evidence: z.string().regex(/^e\d{1,3}$/) }).strict(),
  z.object({ type: z.literal('limitation'), code: z.enum(Object.keys(LIMITATIONS) as [Limitation, ...Limitation[]]) }).strict(),
]);
export type Claim = z.infer<typeof Claim>;

/** A claim after verification, with the sentence the server wrote for it and everything behind it. */
export const VerifiedStatement = z.object({
  type: z.enum(['scope', 'fact', 'compare', 'rank', 'trend', 'quote', 'limitation']),
  text: z.string(),
  /** Result or evidence id cited, or null for a limitation. */
  citation: z.string().nullable(),
  /** Full provenance of every number in the text. */
  facts: z.array(Fact),
  evidence: z.string().nullable(),
});
export type VerifiedStatement = z.infer<typeof VerifiedStatement>;
