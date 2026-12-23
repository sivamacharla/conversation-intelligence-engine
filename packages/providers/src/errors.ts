import type { Usage } from './types';

/**
 * Normalised provider failures. Messages are fixed strings: a provider's response body (which can
 * quote the prompt) and request headers (which carry credentials) are never copied into an error.
 */
export type ProviderErrorKind =
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'aborted'
  | 'network'
  | 'auth'
  | 'invalid_request'
  | 'context_too_large'
  | 'model_unavailable'
  | 'invalid_output'
  | 'refused'
  | 'budget_exceeded';

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(['rate_limited', 'unavailable', 'timeout', 'network', 'invalid_output']);

const MESSAGES: Record<ProviderErrorKind, string> = {
  rate_limited: 'The provider is rate limiting requests.',
  unavailable: 'The provider is temporarily unavailable.',
  timeout: 'The provider did not answer in time.',
  aborted: 'The request was cancelled.',
  network: 'The provider could not be reached.',
  auth: 'The provider rejected the credentials.',
  invalid_request: 'The provider rejected the request.',
  context_too_large: 'The request is larger than the model accepts.',
  model_unavailable: 'The configured model is not available.',
  invalid_output: 'The provider returned output that does not match the required schema.',
  refused: 'The model declined to answer this request.',
  budget_exceeded: 'The run budget does not allow another provider call.',
};

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    /** usage: what the provider reported for a request that was processed but then failed (for example truncated output). */
    readonly details: { status?: number; retryAfterMs?: number; provider?: string; issues?: string[]; usage?: Usage; /** Asking again cannot help, although this kind usually passes. */ final?: boolean } = {},
  ) {
    super(MESSAGES[kind]);
    this.name = 'ProviderError';
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind) && this.details.final !== true;
  }
}

/** Retry-After as seconds or an HTTP date, in ms, capped at 60 s. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 60_000) : undefined;
}

export function errorFromStatus(status: number, retryAfter: string | null | undefined, provider: string): ProviderError {
  const details = { status, provider, retryAfterMs: parseRetryAfter(retryAfter) };
  if (status === 429) return new ProviderError('rate_limited', details);
  if (status === 401 || status === 403) return new ProviderError('auth', details);
  if (status === 404) return new ProviderError('model_unavailable', details);
  if (status === 408) return new ProviderError('timeout', details);
  if (status === 413) return new ProviderError('context_too_large', details);
  if (status >= 500) return new ProviderError('unavailable', details);
  return new ProviderError('invalid_request', details);
}
