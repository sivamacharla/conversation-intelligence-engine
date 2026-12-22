import { z } from 'zod';
import { Count, Instant, Uuid } from './common';
import { RateDto } from './intelligence';

export const FEEDBACK_TARGETS = ['extraction_field', 'topic_assignment', 'insight', 'chat_message'] as const;
export const FEEDBACK_VERDICTS = ['correct', 'incorrect', 'unsupported', 'helpful'] as const;

export const FeedbackBody = z
  .object({
    targetType: z.enum(FEEDBACK_TARGETS),
    targetId: Uuid,
    /** For extraction_field: which field. */
    field: z.enum(['intent', 'product', 'issue', 'sentiment', 'urgency', 'resolution', 'nextStep']).optional(),
    verdict: z.enum(FEEDBACK_VERDICTS),
    correctedValue: z.string().trim().min(1).max(300).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((b) => (b.targetType === 'extraction_field') === (b.field !== undefined), { message: 'field is required for extraction_field feedback, and only there', path: ['field'] })
  .refine((b) => b.correctedValue === undefined || b.verdict === 'incorrect', { message: 'a corrected value goes with an "incorrect" verdict', path: ['correctedValue'] });
export type FeedbackBody = z.infer<typeof FeedbackBody>;

export const FeedbackDto = z.object({
  id: z.string(),
  targetType: z.enum(FEEDBACK_TARGETS),
  targetId: z.string(),
  field: z.string().nullable(),
  verdict: z.enum(FEEDBACK_VERDICTS),
  correctedValue: z.string().nullable(),
  promptVersion: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});
export type FeedbackDto = z.infer<typeof FeedbackDto>;

/** Quality per producing version: share of feedback that says the output was right. */
export const FeedbackSummaryDto = z.object({
  groups: z.array(
    z.object({
      targetType: z.enum(FEEDBACK_TARGETS),
      promptVersion: z.string().nullable(),
      provider: z.string().nullable(),
      model: z.string().nullable(),
      total: Count,
      byVerdict: z.record(z.string(), Count),
      /** correct (or helpful) over all feedback for that group, with a 95% interval. */
      positive: RateDto,
    }),
  ),
});
export type FeedbackSummaryDto = z.infer<typeof FeedbackSummaryDto>;
