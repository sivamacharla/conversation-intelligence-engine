import { z } from 'zod';
import { Instant } from './common';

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
  summary: z.string(),
  insufficient: z.boolean(),
  data: z.unknown(),
  facts: z.array(z.unknown()).optional(),
  evidence: z.array(ChatEvidenceDto),
});
export type ChatToolResultDto = z.infer<typeof ChatToolResultDto>;

export const ChatMessageDto = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  status: z.enum(CHAT_STATUSES).nullable(),
  toolResults: z.array(ChatToolResultDto).nullable(),
  citations: z.array(z.string()),
  flags: z.array(z.string()),
  createdAt: Instant,
});
export type ChatMessageDto = z.infer<typeof ChatMessageDto>;

export const ChatThreadDetailDto = ChatThreadDto.extend({ messages: z.array(ChatMessageDto) });
export type ChatThreadDetailDto = z.infer<typeof ChatThreadDetailDto>;

export const AskResponseDto = z.object({
  message: ChatMessageDto,
  usage: z.object({ requests: z.number().int().nonnegative(), inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(), estimated: z.boolean() }),
});
export type AskResponseDto = z.infer<typeof AskResponseDto>;
