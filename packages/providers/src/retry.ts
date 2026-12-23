import { ProviderError } from './errors';
import type { GenerateRequest, GenerateResult, LlmProvider } from './types';

export interface RetryOptions {
  /** Total attempts, including the first (bounded: 1-6). */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /**
   * The longest Retry-After to wait for (default: maxDelayMs). A longer one is not cut short, which
   * would only use up the attempts while the limit still holds: the call fails as rate_limited.
   */
  maxRetryAfterMs?: number;
  /** Called before each retry with safe metadata only. */
  onRetry?: (info: { purpose: string; attempt: number; kind: string; delayMs: number }) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Waits ms, or rejects at once when the signal aborts. Leaves no timer or listener behind (E07). */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError('aborted'));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProviderError('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Retries retryable provider errors with exponential backoff and full jitter; a rate limit's
 * Retry-After is honoured up to maxRetryAfterMs. Invalid output is retried too, since a model may
 * answer correctly the second time. Everything else (auth, bad request, budget, cancellation) fails
 * at once.
 */
export function withRetries(provider: LlmProvider, options: RetryOptions = {}): LlmProvider {
  const maxAttempts = Math.min(6, Math.max(1, options.maxAttempts ?? 3));
  const base = options.baseDelayMs ?? 250;
  const cap = options.maxDelayMs ?? 8_000;
  const longest = options.maxRetryAfterMs ?? cap;
  const sleep = options.sleep ?? defaultSleep;
  return {
    name: provider.name,
    model: provider.model,
    settings: provider.settings,
    async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
      if (request.signal?.aborted) throw new ProviderError('aborted', { provider: provider.name });
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await provider.generate(request);
          return { ...result, attempts: attempt };
        } catch (error) {
          if (!(error instanceof ProviderError) || !error.retryable || attempt >= maxAttempts || request.signal?.aborted) throw error;
          const wait = error.details.retryAfterMs ?? 0;
          if (wait > longest) throw error;
          const delayMs = Math.max(wait, Math.random() * Math.min(cap, base * 2 ** (attempt - 1)));
          options.onRetry?.({ purpose: request.purpose, attempt, kind: error.kind, delayMs: Math.round(delayMs) });
          await sleep(delayMs, request.signal);
        }
      }
    },
  };
}
