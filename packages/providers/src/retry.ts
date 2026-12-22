import { ProviderError } from './errors';
import type { GenerateRequest, GenerateResult, LlmProvider } from './types';

export interface RetryOptions {
  /** Total attempts, including the first (bounded: 1-6). */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Called before each retry with safe metadata only. */
  onRetry?: (info: { purpose: string; attempt: number; kind: string; delayMs: number }) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError('aborted'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new ProviderError('aborted'));
    });
  });
}

/**
 * Retries retryable provider errors with exponential backoff and full jitter; a rate limit's
 * Retry-After is honoured (capped at maxDelayMs). Invalid output is retried too, since a model may
 * answer correctly the second time. Everything else (auth, bad request, budget, cancellation) fails
 * at once.
 */
export function withRetries(provider: LlmProvider, options: RetryOptions = {}): LlmProvider {
  const maxAttempts = Math.min(6, Math.max(1, options.maxAttempts ?? 3));
  const base = options.baseDelayMs ?? 250;
  const cap = options.maxDelayMs ?? 8_000;
  const sleep = options.sleep ?? defaultSleep;
  return {
    name: provider.name,
    model: provider.model,
    async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await provider.generate(request);
          return { ...result, attempts: attempt };
        } catch (error) {
          if (!(error instanceof ProviderError) || !error.retryable || attempt >= maxAttempts || request.signal?.aborted) throw error;
          const backoff = Math.random() * Math.min(cap, base * 2 ** (attempt - 1));
          const delayMs = Math.min(cap, Math.max(backoff, error.details.retryAfterMs ?? 0));
          options.onRetry?.({ purpose: request.purpose, attempt, kind: error.kind, delayMs: Math.round(delayMs) });
          await sleep(delayMs, request.signal);
        }
      }
    },
  };
}
