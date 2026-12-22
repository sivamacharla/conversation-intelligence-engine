import { z } from 'zod';
import { Count, Instant, PageQuery } from './common';

export const SPEAKER_ROLES = ['agent', 'customer', 'system', 'unknown'] as const;
export const SpeakerRole = z.enum(SPEAKER_ROLES);
export type SpeakerRole = z.infer<typeof SpeakerRole>;

const optionalFilter = z.string().trim().min(1).max(64).optional();

export const ConversationListQuery = PageQuery.extend({
  batchId: z.uuid().optional(),
  product: optionalFilter,
  region: optionalFilter,
  team: optionalFilter,
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  q: z.string().trim().min(2).max(100).optional(),
});
export type ConversationListQuery = z.infer<typeof ConversationListQuery>;

export const ConversationSummaryDto = z.object({
  id: z.string(),
  externalId: z.string(),
  startedAt: Instant,
  sourceTimezone: z.string().nullable(),
  product: z.string().nullable(),
  region: z.string().nullable(),
  team: z.string().nullable(),
  channel: z.string().nullable(),
  segmentCount: Count,
  charCount: Count,
  batchId: z.string(),
  preview: z.string(),
  redactions: z.record(z.string(), Count),
});
export type ConversationSummaryDto = z.infer<typeof ConversationSummaryDto>;

export const SegmentDto = z.object({
  id: z.string(),
  index: Count,
  speaker: SpeakerRole,
  speakerLabel: z.string().nullable(),
  text: z.string(),
  charStart: Count,
  charEnd: Count,
  startMs: Count.nullable(),
  /**
   * Masks the redactor generated, as offsets into `text`. Placeholder-shaped text outside these is
   * literal input. Null for segments ingested before spans were recorded.
   */
  redactions: z.array(z.object({ type: z.string(), start: Count, end: Count })).nullable(),
}).refine((s) => s.charStart <= s.charEnd && s.charEnd - s.charStart === s.text.length, { message: 'segment offsets do not match its text' });
export type SegmentDto = z.infer<typeof SegmentDto>;

export const ConversationDetailDto = ConversationSummaryDto.extend({
  transcriptText: z.string(),
  segments: z.array(SegmentDto),
  contentHash: z.string(),
  versions: z.object({ schema: z.string(), redaction: z.string() }),
  createdAt: Instant,
}).refine((c) => c.segments.every((s) => c.transcriptText.slice(s.charStart, s.charEnd) === s.text), {
  message: 'segment offsets do not index the transcript',
});
export type ConversationDetailDto = z.infer<typeof ConversationDetailDto>;

const Facet = z.array(z.object({ value: z.string().nullable(), count: Count }));
export const ConversationFacetsDto = z.object({
  total: Count,
  products: Facet,
  regions: Facet,
  teams: Facet,
  dateRange: z.object({ min: z.string().nullable(), max: z.string().nullable() }),
});
export type ConversationFacetsDto = z.infer<typeof ConversationFacetsDto>;
