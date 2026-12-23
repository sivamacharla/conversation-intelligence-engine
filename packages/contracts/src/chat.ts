import { z } from 'zod';
import { Instant } from './common';
import { Fact, Ranking, ResultScope, TrendFact, VerifiedStatement } from './facts';

export const CHAT_STATUSES = ['answered', 'insufficient_evidence', 'declined', 'failed'] as const;

export const ChatThreadDto = z.object({ id: z.string(), title: z.string(), createdAt: Instant, updatedAt: Instant });
export type ChatThreadDto = z.infer<typeof ChatThreadDto>;

export const ChatEvidenceDto = z.object({ id: z.string(), conversationId: z.string(), externalId: z.string(), segmentId: z.string(), segmentIndex: z.number().int().nonnegative(), quote: z.string() });
export type ChatEvidenceDto = z.infer<typeof ChatEvidenceDto>;

/** What one read-only tool returned: its numbers come from SQL, never from the model. */
export const ChatToolResultDto = z.object({
  id: z.string(),
  tool: z.string(),
  args: z.unknown(),
  insufficient: z.boolean(),
  scope: ResultScope.nullable().default(null),
  facts: z.array(Fact).catch([]).default([]),
  trends: z.array(TrendFact).catch([]).default([]),
  ranking: Ranking.optional(),
  evidence: z.array(ChatEvidenceDto),
  /** Only on answers stored before facts carried their own metric and subject. */
  summary: z.string().optional(),
});
export type ChatToolResultDto = z.infer<typeof ChatToolResultDto>;

export const ChatMessageDto = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  status: z.enum(CHAT_STATUSES).nullable(),
  toolResults: z.array(ChatToolResultDto).nullable(),
  /** The answer sentence by sentence with its sources; null for questions and older answers. */
  statements: z.array(VerifiedStatement).nullable().default(null),
  citations: z.array(z.string()),
  flags: z.array(z.string()),
  createdAt: Instant,
});
export type ChatMessageDto = z.infer<typeof ChatMessageDto>;

export const ChatThreadDetailDto = ChatThreadDto.extend({
  /** The newest messages, oldest first. */
  messages: z.array(ChatMessageDto),
  /** Pass as `before` for the page of earlier messages; null at the start of the thread. */
  previousCursor: z.string().nullable().default(null),
});
export type ChatThreadDetailDto = z.infer<typeof ChatThreadDetailDto>;

export const AskResponseDto = z.object({
  message: ChatMessageDto,
  usage: z.object({ requests: z.number().int().nonnegative(), inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(), estimated: z.boolean() }),
});
export type AskResponseDto = z.infer<typeof AskResponseDto>;
