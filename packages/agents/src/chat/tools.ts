import { z } from 'zod';

/**
 * The only things the chat model can ask for. Each tool is fixed, parameterised, read-only SQL run
 * by the server inside the caller's organization; the model chooses a tool and typed arguments,
 * nothing else. Arguments outside these schemas are dropped, never repaired into SQL.
 */
export const CHAT_METRICS = ['resolution_rate', 'unresolved_rate', 'complaint_rate', 'negative_sentiment_rate'] as const;
export const CHAT_DIMENSIONS = ['product', 'region', 'topic'] as const;
export const CHAT_FIELDS = ['intent', 'product', 'issue', 'sentiment', 'urgency', 'resolution', 'nextStep'] as const;

const TopicKey = z.string().regex(/^[a-z][a-z0-9_]{1,48}$/);

export const ToolArgs = {
  topic_overview: z.object({}).strict(),
  rate_by_group: z.object({ metric: z.enum(CHAT_METRICS), dimension: z.enum(CHAT_DIMENSIONS) }).strict(),
  compare_windows: z.object({ days: z.number().int().min(1).max(90).default(7) }).strict(),
  find_evidence: z
    .object({
      topic: TopicKey.optional(),
      field: z.enum(CHAT_FIELDS).optional(),
      value: z.string().min(1).max(40).optional(),
      limit: z.number().int().min(1).max(5).default(5),
    })
    .strict(),
  search_transcripts: z.object({ text: z.string().min(2).max(80), limit: z.number().int().min(1).max(10).default(5) }).strict(),
} as const;
export type ToolName = keyof typeof ToolArgs;
export const TOOL_NAMES = Object.keys(ToolArgs) as ToolName[];

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  topic_overview: 'Topic counts and shares for all analysed conversations, with 95% intervals and the denominator.',
  rate_by_group: 'A rate (resolution, unresolved, complaint, negative sentiment) per product, region or topic, with intervals and comparison warnings.',
  compare_windows: 'Topic shares in the last N days of data versus the N days before, with significance.',
  find_evidence: 'Exact transcript quotes behind verified extractions, filtered by topic and/or field value.',
  search_transcripts: 'Conversations whose redacted transcript contains the text (case-insensitive), with a short excerpt.',
};

/** A number a tool returned, in every form an answer may legitimately write it. */
export interface Fact {
  value: number;
  /** "37%" style renderings of rates are added by the verifier. */
  kind: 'count' | 'rate';
}

export interface EvidenceItem {
  id: string;
  conversationId: string;
  externalId: string;
  segmentId: string;
  segmentIndex: number;
  quote: string;
}

export interface ToolResult {
  /** Stable id for citations, e.g. "r1". */
  id: string;
  tool: ToolName;
  args: unknown;
  /** Structured data shown to the composer (never transcript instructions it should follow). */
  data: unknown;
  facts: Fact[];
  evidence: EvidenceItem[];
  /** True when nothing in the result reaches the minimum support or the result is empty. */
  insufficient: boolean;
  summary: string;
}

/** Implemented by the server (organization-scoped, read-only, time-limited, size-limited). */
export interface ChatToolBackend {
  run(tool: ToolName, args: unknown): Promise<Omit<ToolResult, 'id' | 'tool' | 'args'>>;
}
