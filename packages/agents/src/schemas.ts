import { z } from 'zod';

/** A redacted transcript segment as agents see it. `text` is already masked. */
export const SegmentView = z.object({
  id: z.string(),
  index: z.number().int().nonnegative(),
  speaker: z.enum(['agent', 'customer', 'system', 'unknown']),
  text: z.string(),
});
export type SegmentView = z.infer<typeof SegmentView>;

export const ConversationView = z.object({
  id: z.string(),
  product: z.string().nullable(),
  region: z.string().nullable(),
  startedAt: z.string(),
  segments: z.array(SegmentView).min(1),
});
export type ConversationView = z.infer<typeof ConversationView>;

export const TOPIC_KEY = /^[a-z][a-z0-9_]{1,48}$/;
export const UNKNOWN_TOPIC = 'unclassified';

export const TaxonomyTopic = z.object({
  key: z.string().regex(TOPIC_KEY),
  label: z.string().min(1).max(80),
  description: z.string().min(1).max(300),
});
export type TaxonomyTopic = z.infer<typeof TaxonomyTopic>;

// --- Discovery -----------------------------------------------------------------------------

export const DiscoveryProposal = z.object({
  schemaVersion: z.literal('discovery.v1'),
  topics: z
    .array(
      TaxonomyTopic.extend({
        emerging: z.boolean(),
        evidence: z.array(z.object({ conversationId: z.string(), segmentId: z.string() })).min(1).max(5),
      }),
    )
    .max(20),
});
export type DiscoveryProposal = z.infer<typeof DiscoveryProposal>;

// --- Extraction ----------------------------------------------------------------------------

export const Evidence = z.object({
  segmentId: z.string(),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  quote: z.string().min(1).max(500),
});
export type Evidence = z.infer<typeof Evidence>;

/**
 * A field is either stated (with evidence), not mentioned at all, or stated to be absent
 * ("I have no other issue", with evidence). Missing and negative information stay distinct.
 */
function field<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion('status', [
    z.object({ status: z.literal('present'), value, evidence: z.array(Evidence).min(1).max(5) }),
    z.object({ status: z.literal('not_mentioned') }),
    z.object({ status: z.literal('explicitly_none'), evidence: z.array(Evidence).min(1).max(5) }),
  ]);
}

export const SENTIMENTS = ['positive', 'neutral', 'negative', 'mixed'] as const;
export const URGENCIES = ['low', 'medium', 'high'] as const;
export const RESOLUTIONS = ['resolved', 'unresolved', 'escalated', 'callback_scheduled'] as const;

export const ExtractionOutput = z.object({
  schemaVersion: z.literal('extraction.v3'),
  intent: field(z.string().min(1).max(200)),
  product: field(z.string().min(1).max(100)),
  issue: field(z.string().min(1).max(300)),
  sentiment: field(z.enum(SENTIMENTS)),
  urgency: field(z.enum(URGENCIES)),
  resolution: field(z.enum(RESOLUTIONS)),
  nextStep: field(z.string().min(1).max(200)),
  /** Every topic needs exact evidence too (v2): a topic without a quote is not assigned. */
  topics: z.array(z.object({ key: z.string().regex(TOPIC_KEY), confidence: z.number().min(0).max(1), evidence: z.array(Evidence).min(1).max(3) })).max(5),
  confidence: z.number().min(0).max(1),
});
export type ExtractionOutput = z.infer<typeof ExtractionOutput>;

export const EXTRACTION_FIELDS = ['intent', 'product', 'issue', 'sentiment', 'urgency', 'resolution', 'nextStep'] as const;
export type ExtractionField = (typeof EXTRACTION_FIELDS)[number];
/** What the critic checks: every extracted field, and the primary topic. */
export const CLAIM_FIELDS = [...EXTRACTION_FIELDS, 'topic'] as const;
export type ClaimField = (typeof CLAIM_FIELDS)[number];

// --- Critic --------------------------------------------------------------------------------

export const CRITIC_REASONS = ['supported', 'quote_does_not_support_value', 'contradicted_elsewhere', 'too_vague', 'insufficient_evidence'] as const;

export const CriticOutput = z.object({
  schemaVersion: z.literal('critic.v3'),
  // Room for one verdict per claim plus duplicates, which review() resolves conservatively.
  verdicts: z.array(z.object({ field: z.enum(CLAIM_FIELDS), outcome: z.enum(['pass', 'fail', 'uncertain']), reason: z.enum(CRITIC_REASONS) })).max(CLAIM_FIELDS.length * 2),
});
export type CriticOutput = z.infer<typeof CriticOutput>;
