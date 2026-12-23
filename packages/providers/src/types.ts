import { z } from 'zod';
import { ProviderError } from './errors';
import { outputAllowance, type ModelSettings } from './settings';

export type ProviderName = 'mock' | 'openai' | 'bedrock';

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

export interface GenerateRequest<T> {
  /** Which agent step is asking, e.g. "extraction.extract". Logged; the prompt never is. */
  purpose: string;
  /** A more specific name for choosing the model: used if a route has it, otherwise `purpose` decides. */
  route?: string;
  messages: ChatMessage[];
  /** The output must parse as JSON and pass this schema, or the call fails with invalid_output. */
  schema: z.ZodType<T>;
  schemaName: string;
  /**
   * What to ask for, when that can be said more exactly than `schema` accepts (arguments per tool
   * instead of any object). The answer is still judged by `schema` alone.
   */
  asks?: z.ZodType;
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
  /** How many of the output tokens were spent thinking, when the provider says so. Already counted in outputTokens. */
  reasoningTokens?: number;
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
  /** What is particular about this model; wrappers pass it on. */
  readonly settings?: ModelSettings;
  /** Another model of the same provider for outages, when one is configured (see guardProvider). */
  readonly fallback?: LlmProvider;
  generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>>;
}

/**
 * The most tokens one call can be charged on either side. No model accepts or writes this many, so a
 * larger count is a broken report. It is charged at this size (N405): enough to close any budget,
 * and small enough for the database's counters.
 */
export const MAX_TOKENS_PER_CALL = 50_000_000;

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
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      if (!Number.isInteger(value) || value > MAX_TOKENS_PER_CALL) estimated = true;
      return Math.min(MAX_TOKENS_PER_CALL, Math.ceil(value));
    }
    estimated = true;
    return Math.min(MAX_TOKENS_PER_CALL, Math.max(0, Math.ceil(Number.isFinite(alt) ? alt : 0)));
  };
  const inputTokens = pick(r.inputTokens, fallback.inputTokens);
  const outputTokens = pick(r.outputTokens, fallback.outputTokens);
  const thought = (r as { reasoningTokens?: unknown }).reasoningTokens;
  return { inputTokens, outputTokens, estimated, ...(typeof thought === 'number' && Number.isFinite(thought) && thought >= 0 ? { reasoningTokens: Math.min(outputTokens, Math.ceil(thought)) } : {}) };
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

const schemaText = new WeakMap<z.ZodType, string>();

/**
 * The input tokens to reserve for a request (N405). estimateTokens is an average, and an average is
 * exceeded half the time; a reservation has to be a ceiling. So this counts everything that is sent,
 * the output schema included, and counts it densely: ids, digits and punctuation split into far more
 * tokens than words do. The part that was not needed is given back as soon as the call returns.
 */
export function reservationTokens(request: Pick<GenerateRequest<unknown>, 'messages' | 'schema' | 'schemaName' | 'asks'>): number {
  const asked = request.asks ?? request.schema;
  let schema = schemaText.get(asked);
  if (schema === undefined) {
    try {
      schema = JSON.stringify(z.toJSONSchema(asked));
    } catch {
      // Not expressible as JSON Schema: a paid adapter cannot send it either.
      schema = '';
    }
    schemaText.set(asked, schema);
  }
  let words = 0;
  let dense = 0;
  let other = 0;
  for (const text of [...request.messages.map((m) => m.content), schema, request.schemaName]) {
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c >= 0x80) other++;
      else if (c === 32 || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) words++;
      else dense++;
    }
  }
  // Roles and separators around each message, and around the schema.
  return Math.ceil(words / 3) + dense + 2 * other + 8 * (request.messages.length + 1);
}

/** Refuses a request the model cannot take, before it is sent. The provider would refuse it too, or bill it at another rate. */
export function assertFits(provider: Pick<LlmProvider, 'name' | 'settings'>, request: Pick<GenerateRequest<unknown>, 'messages' | 'schema' | 'schemaName' | 'asks' | 'maxOutputTokens'>): void {
  const limit = provider.settings?.contextTokens;
  if (typeof limit === 'number' && reservationTokens(request) + outputAllowance(provider, request) > limit) throw new ProviderError('context_too_large', { provider: provider.name, issues: [`more than ${limit} tokens`] });
}
