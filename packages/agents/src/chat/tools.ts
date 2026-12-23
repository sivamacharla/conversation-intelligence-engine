import type { Fact, Ranking, ResultScope, TrendFact } from '@cie/contracts';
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

/** Limits a tool to the last N days of data; without it the tool covers all data. */
const Days = z.number().int().min(1).max(366).optional();

export const ToolArgs = {
  topic_overview: z.object({ days: Days }).strict(),
  rate_by_group: z.object({ metric: z.enum(CHAT_METRICS), dimension: z.enum(CHAT_DIMENSIONS), days: Days }).strict(),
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
  topic_overview: 'Share of analysed conversations per topic, over all data or the last N days (days).',
  rate_by_group: 'A rate (resolution_rate, unresolved_rate, complaint_rate, negative_sentiment_rate) per product, region or topic, over all data or the last N days (days).',
  compare_windows: 'Topic shares in the last N days of data versus the N days before, with significance.',
  find_evidence: 'Exact transcript quotes behind verified extractions, filtered by topic and/or field value.',
  search_transcripts: 'Conversations whose redacted transcript contains the text (case-insensitive), with a short excerpt.',
};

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
  /** The period and coverage behind this result; null for tools that only find examples. */
  scope: ResultScope | null;
  /** The only numbers an answer may use, each with its metric, subject, period and denominator. */
  facts: Fact[];
  trends: TrendFact[];
  /** Set when `facts` lists only some of the groups: how many were compared, and which ends of the ranking the list kept (P412). */
  ranking?: Ranking;
  /** Example quotes. How many were returned is a display limit, not a statistic, so it is never a fact (M310). */
  evidence: EvidenceItem[];
  /** True when nothing in the result reaches the minimum support or the result is empty. */
  insufficient: boolean;
}

/** Implemented by the server (organization-scoped, read-only, time-limited, size-limited). */
export interface ChatToolBackend {
  run(tool: ToolName, args: unknown): Promise<ToolOutput>;
  /**
   * The ids of the given items that are not exact text of the named segment, of the named
   * conversation, in the caller's organization. Checked again right before an answer is shown.
   */
  rejectEvidence(items: readonly EvidenceItem[]): Promise<string[]>;
}

export type ToolOutput = Omit<ToolResult, 'id' | 'tool' | 'args'>;
