import { z } from 'zod';
import { Count, CountRecord, Instant, Uuid } from './common';
import { AGENT_RUN_STATUSES, AGENT_TASK_STATUSES } from './state-machine';

/**
 * Hard ceilings for one analysis run. The defaults are deliberately small, but enough for a run of the
 * largest size: about 3,800 tokens per conversation without thinking, as much again when claims are
 * looked at twice.
 */
export const ANALYSIS_LIMITS = {
  maxConversations: 500,
  conversationsPerTask: 10,
  maxRequests: 5_000,
  maxTokens: 10_000_000,
  defaultMaxRequests: 1_500,
  defaultMaxTokens: 4_000_000,
} as const;

export const CreateAnalysisRunBody = z
  .object({
    scope: z.union([
      z.object({ batchId: Uuid }).strict(),
      z.object({ conversationIds: z.array(Uuid).min(1).max(ANALYSIS_LIMITS.maxConversations) }).strict(),
      z.object({ latest: z.number().int().min(1).max(ANALYSIS_LIMITS.maxConversations) }).strict(),
    ]),
    /** Reuse an existing taxonomy and skip discovery. */
    taxonomyVersionId: Uuid.optional(),
    options: z
      .object({
        sampleSize: z.number().int().min(5).max(200).default(60),
        maxTopics: z.number().int().min(2).max(20).default(12),
        criticRounds: z.number().int().min(0).max(3).default(1),
        seed: z.number().int().min(0).max(2 ** 31 - 1).default(1),
      })
      .strict()
      .default({ sampleSize: 60, maxTopics: 12, criticRounds: 1, seed: 1 }),
    budget: z
      .object({
        maxRequests: z.number().int().min(1).max(ANALYSIS_LIMITS.maxRequests).default(ANALYSIS_LIMITS.defaultMaxRequests),
        maxTokens: z.number().int().min(1_000).max(ANALYSIS_LIMITS.maxTokens).default(ANALYSIS_LIMITS.defaultMaxTokens),
        /** A spending limit. Refused unless a price is configured for the server's model (fail closed). */
        maxCostUsd: z.number().positive().max(10_000).optional(),
      })
      .strict()
      .default({ maxRequests: ANALYSIS_LIMITS.defaultMaxRequests, maxTokens: ANALYSIS_LIMITS.defaultMaxTokens }),
  })
  .strict();
export type CreateAnalysisRunBody = z.infer<typeof CreateAnalysisRunBody>;

export const AgentRunStatusSchema = z.enum(AGENT_RUN_STATUSES);
export const AgentTaskStatusSchema = z.enum(AGENT_TASK_STATUSES);

export const TopicSummaryDto = z.object({
  key: z.string(),
  label: z.string(),
  conversations: Count,
  share: z.number().min(0).max(1),
  needsReview: Count,
  byProduct: CountRecord,
  byRegion: CountRecord,
  sentiment: CountRecord,
  resolution: CountRecord,
  firstHalf: Count,
  secondHalf: Count,
  emerging: z.boolean(),
});
export type TopicSummaryDto = z.infer<typeof TopicSummaryDto>;

export const RunSummaryDto = z.object({
  /** Conversations with a stored extraction (the denominator of topic shares). */
  conversations: Count,
  /** Every conversation in scope (the denominator of coverage). Missing in summaries written before it existed. */
  population: Count.optional(),
  accepted: Count,
  needsReview: Count,
  failed: Count,
  /** Deleted after the run was created, so not analysed and not counted. Missing in older summaries. */
  deleted: Count.optional(),
  coverage: z.number().min(0).max(1),
  window: z.object({ from: Instant, to: Instant }).nullable(),
  /** False when the window is too short to compare halves; then no topic is marked emerging (E03). Summaries stored before this field existed read as false. */
  trendAvailable: z.boolean().default(false),
  topics: z.array(TopicSummaryDto),
});
export type RunSummaryDto = z.infer<typeof RunSummaryDto>;

export const AnalysisRunDto = z.object({
  id: z.string(),
  status: AgentRunStatusSchema,
  kind: z.string(),
  conversations: Count,
  taxonomyVersionId: z.string().nullable(),
  provider: z.string(),
  budget: z.object({
    maxRequests: Count,
    maxTokens: Count,
    usedRequests: Count,
    usedTokens: Count,
    maxCostUsd: z.number().nonnegative().nullable(),
    /** Held or used spend; 0 when no price is configured (then cost is not tracked). */
    usedCostUsd: z.number().nonnegative(),
  }),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  cancelRequested: z.boolean(),
  createdAt: Instant,
  startedAt: Instant.nullable(),
  finishedAt: Instant.nullable(),
});
export type AnalysisRunDto = z.infer<typeof AnalysisRunDto>;

export const AnalysisRunDetailDto = AnalysisRunDto.extend({
  tasks: z.array(z.object({ stage: z.string(), status: AgentTaskStatusSchema, count: Count })),
  usage: z.object({
    calls: Count,
    failedCalls: Count,
    inputTokens: Count,
    outputTokens: Count,
    estimated: z.boolean(),
    byPurpose: z.array(z.object({ purpose: z.string(), calls: Count, failedCalls: Count, inputTokens: Count, outputTokens: Count })),
  }),
  summary: RunSummaryDto.nullable(),
});
export type AnalysisRunDetailDto = z.infer<typeof AnalysisRunDetailDto>;

export const TaxonomyDto = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  status: z.enum(['active', 'retired']),
  source: z.string(),
  runId: z.string().nullable(),
  sampleSize: Count,
  sampleCoverage: z.number().min(0).max(1).nullable(),
  topicCount: Count,
  createdAt: Instant,
});
export type TaxonomyDto = z.infer<typeof TaxonomyDto>;

export const TopicDto = z.object({
  id: z.string(),
  key: z.string(),
  label: z.string(),
  description: z.string(),
  proposedEmerging: z.boolean(),
  /** Conversations whose primary topic this is, across runs that used this taxonomy. */
  conversations: Count,
});
export type TopicDto = z.infer<typeof TopicDto>;

export const TaxonomyDetailDto = TaxonomyDto.extend({ topics: z.array(TopicDto) });
export type TaxonomyDetailDto = z.infer<typeof TaxonomyDetailDto>;

export const TopicConversationDto = z.object({
  conversationId: z.string(),
  externalId: z.string(),
  startedAt: Instant,
  product: z.string().nullable(),
  region: z.string().nullable(),
  extractionId: z.string(),
  status: z.enum(['accepted', 'needs_review']),
  confidence: z.number().min(0).max(1),
  rank: Count,
  issue: z.string().nullable(),
});
export type TopicConversationDto = z.infer<typeof TopicConversationDto>;

export const EXTRACTION_FIELD_NAMES = ['intent', 'product', 'issue', 'sentiment', 'urgency', 'resolution', 'nextStep'] as const;

export const EvidenceDto = z
  .object({
    segmentId: z.string(),
    segmentIndex: Count,
    start: Count,
    end: Count,
    quote: z.string().min(1),
  })
  .refine((e) => e.end > e.start, { message: 'evidence end must be after start' });

export const ExtractionFieldDto = z.object({
  status: z.enum(['present', 'not_mentioned', 'explicitly_none']),
  value: z.string().nullable(),
  review: z.enum(['accepted', 'needs_review', 'rejected']),
  reasons: z.array(z.string()),
  critic: z.object({ outcome: z.enum(['pass', 'fail', 'uncertain']), reason: z.string() }).nullable(),
  evidence: z.array(EvidenceDto),
});
export type ExtractionFieldDto = z.infer<typeof ExtractionFieldDto>;

export const ExtractionDto = z.object({
  id: z.string(),
  runId: z.string(),
  conversationId: z.string(),
  taxonomyVersionId: z.string(),
  status: z.enum(['accepted', 'needs_review']),
  confidence: z.number().min(0).max(1),
  support: z.number().min(0).max(1),
  rounds: Count,
  flags: z.array(z.string()),
  createdAt: Instant,
  fields: z.record(z.enum(EXTRACTION_FIELD_NAMES), ExtractionFieldDto),
  topics: z.array(
    z.object({
      id: z.string(),
      key: z.string(),
      label: z.string(),
      rank: Count,
      confidence: z.number().min(0).max(1),
      review: z.enum(['accepted', 'needs_review']),
      reasons: z.array(z.string()),
      evidence: z.array(EvidenceDto),
    }),
  ),
  /** The model's self-reported confidence; `confidence` is capped by verified support. */
  modelConfidence: z.number().min(0).max(1).nullable(),
});
export type ExtractionDto = z.infer<typeof ExtractionDto>;
