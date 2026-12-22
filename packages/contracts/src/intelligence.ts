import { z } from 'zod';
import { Count, Instant, Uuid } from './common';

export const ANALYTICS_LIMITS = { maxWindowDays: 366, maxGroups: 50, defaultMinSupport: 10, weeklyTopics: 8 } as const;

export const IntelligenceQuery = z
  .object({
    from: Instant,
    to: Instant,
    /** Defaults to the newest active taxonomy. */
    taxonomyVersionId: Uuid.optional(),
    product: z.string().min(1).max(64).optional(),
    region: z.string().min(1).max(64).optional(),
    /** Groups with a smaller denominator are shown but not compared, ranked or called a trend. */
    minSupport: z.coerce.number().int().min(1).max(10_000).default(ANALYTICS_LIMITS.defaultMinSupport),
  })
  .strict()
  .refine((q) => Date.parse(q.to) > Date.parse(q.from), { message: '"to" must be after "from"', path: ['to'] })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= ANALYTICS_LIMITS.maxWindowDays * 86_400_000, { message: `the window may span at most ${ANALYTICS_LIMITS.maxWindowDays} days`, path: ['to'] });
export type IntelligenceQuery = z.infer<typeof IntelligenceQuery>;

export const RateDto = z.object({
  numerator: Count,
  denominator: Count,
  rate: z.number().min(0).max(1).nullable(),
  low: z.number().min(0).max(1).nullable(),
  high: z.number().min(0).max(1).nullable(),
  sufficient: z.boolean(),
});
export type RateDto = z.infer<typeof RateDto>;

export const DifferenceDto = z.object({
  difference: z.number().min(-1).max(1).nullable(),
  low: z.number().nullable(),
  high: z.number().nullable(),
  pValue: z.number().min(0).max(1).nullable(),
  /** Corrected for every comparison shown together (Holm). `significant` uses this one. */
  adjustedPValue: z.number().min(0).max(1).nullable().default(null),
  significant: z.boolean(),
});
export type DifferenceDto = z.infer<typeof DifferenceDto>;

export const COMPARISON_WARNINGS = ['below_minimum_support', 'unequal_group_sizes', 'difference_not_significant', 'reverses_within_strata'] as const;

/** One group's rate, compared with all other groups together. */
export const GroupRateDto = z.object({
  group: z.string(),
  rate: RateDto,
  versusRest: DifferenceDto,
  warnings: z.array(z.enum(COMPARISON_WARNINGS)),
});
export type GroupRateDto = z.infer<typeof GroupRateDto>;

/**
 * Where a number comes from:
 * - metadata: the uploaded data itself (time, product, region): confirmed facts;
 * - verified_extraction: a model claim with exact evidence that the critic passed;
 * - all_extractions: every stored primary topic, verified or not (topic counts are labelled so).
 */
export const BASIS = ['metadata', 'verified_extraction', 'all_extractions'] as const;

export const TopicTrendDto = z.object({
  key: z.string(),
  label: z.string(),
  /** For drilling into the topic's conversations and evidence; null for "unclassified". */
  topicId: z.string().nullable().default(null),
  current: z.object({ count: Count, verified: Count, share: RateDto }),
  previous: z.object({ count: Count, share: RateDto }),
  change: DifferenceDto,
  /** A hypothesis until it is significant with enough support in both windows. */
  trend: z.enum(['rising', 'falling', 'stable', 'insufficient_data']),
  /** The same test on critic-verified topics only. A rise is confirmed only when both agree. */
  verifiedTrend: z.enum(['rising', 'falling', 'stable', 'insufficient_data']).default('insufficient_data'),
  basis: z.enum(BASIS),
});
export type TopicTrendDto = z.infer<typeof TopicTrendDto>;

export const IntelligenceOverviewDto = z.object({
  query: z.object({
    from: Instant,
    to: Instant,
    previousFrom: Instant,
    previousTo: Instant,
    taxonomyVersionId: z.string(),
    product: z.string().nullable(),
    region: z.string().nullable(),
    minSupport: Count,
  }),
  generatedAt: Instant,
  coverage: z.object({
    /** Conversations in the window (metadata). */
    population: Count,
    /** Of those, with an extraction in this taxonomy. */
    analysed: Count,
    analysedShare: RateDto,
    verifiedTopicShare: RateDto,
    needsReview: Count,
  }),
  topics: z.array(TopicTrendDto),
  sentiment: z.object({
    /** Verified sentiment claims: the denominator of the distribution. */
    claims: Count,
    distribution: z.array(z.object({ value: z.string(), count: Count, share: RateDto })),
    unverifiedClaims: Count,
  }),
  resolution: z.object({
    /** What the rate counts; the unresolved rate is always its complement. */
    definition: z.string().default(''),
    overall: RateDto,
    byProduct: z.array(GroupRateDto),
    byRegion: z.array(GroupRateDto),
    byTopic: z.array(GroupRateDto),
  }),
  complaints: z.object({
    definition: z.string(),
    overall: RateDto,
    byProduct: z.array(GroupRateDto),
    byRegion: z.array(GroupRateDto),
  }),
  weekly: z.array(z.object({ week: Instant, topic: z.string(), count: Count })),
  notes: z.array(z.string()),
});
export type IntelligenceOverviewDto = z.infer<typeof IntelligenceOverviewDto>;
