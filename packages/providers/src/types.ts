import type { z } from 'zod';

export type ProviderName = 'mock' | 'openai' | 'bedrock';

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

export interface GenerateRequest<T> {
  /** Which agent step is asking, e.g. "extraction.extract". Logged; the prompt never is. */
  purpose: string;
  messages: ChatMessage[];
  /** The output must parse as JSON and pass this schema, or the call fails with invalid_output. */
  schema: z.ZodType<T>;
  schemaName: string;
  maxOutputTokens: number;
  temperature?: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** True when the provider did not report usage and it was estimated (about 4 characters per token). */
  estimated: boolean;
}

export interface GenerateResult<T> {
  output: T;
  usage: Usage;
  provider: ProviderName;
  model: string;
  latencyMs: number;
  /** The provider's request ID, when it returns one. */
  requestId: string | null;
  /** Provider calls made, including retries (1 = first try). */
  attempts: number;
}

export interface LlmProvider {
  readonly name: ProviderName;
  readonly model: string;
  generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>>;
}

/** Rough token estimate used for budgets and for providers that do not report usage. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
