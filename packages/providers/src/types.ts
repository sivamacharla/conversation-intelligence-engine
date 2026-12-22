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

/**
 * Makes reported usage safe to add up (E05). Each count must be a finite, non-negative number; a
 * fraction rounds up. Anything else (negative, NaN, infinite, not a number, missing) is replaced by
 * the fallback, which callers set to the worst case they reserved, and the result is marked
 * estimated. Usage can therefore never lower a budget.
 */
export function normalizeUsage(raw: unknown, fallback: { inputTokens: number; outputTokens: number }): Usage {
  const r = (raw ?? {}) as Partial<Record<'inputTokens' | 'outputTokens' | 'estimated', unknown>>;
  let estimated = r.estimated === true;
  const pick = (value: unknown, alt: number): number => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) {
      if (!Number.isInteger(value)) estimated = true;
      return Math.ceil(value);
    }
    estimated = true;
    return Math.max(0, Math.ceil(Number.isFinite(alt) ? alt : 0));
  };
  const inputTokens = pick(r.inputTokens, fallback.inputTokens);
  const outputTokens = pick(r.outputTokens, fallback.outputTokens);
  return { inputTokens, outputTokens, estimated };
}

/**
 * Token estimate used for budgets and for providers that do not report usage. Deliberately high:
 * about 4 characters per token for ASCII text, but one token per non-ASCII code unit, because
 * scripts such as Chinese or Japanese use roughly one token per character and a low estimate would
 * let a request through that the budget cannot afford.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 0x80) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 4) + other;
}
