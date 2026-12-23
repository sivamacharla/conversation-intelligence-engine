import { withBudget, type BudgetGate } from './budget';
import { ProviderError, type ProviderErrorKind } from './errors';
import { withInstrumentation, type LlmCallRecord } from './instrument';
import { withRetries, type RetryOptions } from './retry';
import { mapModels } from './routing';
import type { GenerateRequest, GenerateResult, LlmProvider } from './types';

/**
 * Failures a second model may answer for: the first one could not be reached or is out of capacity.
 * Never a refusal, a bad request, wrong credentials, a cancelled call, unusable output or a spending
 * limit: another model must not become a way round any of those.
 */
export const FALLBACK_KINDS: ReadonlySet<ProviderErrorKind> = new Set(['unavailable', 'rate_limited', 'timeout', 'network', 'model_unavailable']);

export interface FallbackEvent {
  purpose: string;
  from: string;
  to: string;
  kind: ProviderErrorKind;
}

/** Asks `second` once `first` has used up its retries on an outage. One step: a fallback has no fallback. */
export function withFallback(first: LlmProvider, second: LlmProvider, onFallback?: (event: FallbackEvent) => void): LlmProvider {
  if (first.name !== second.name) throw new Error(`the fallback of ${first.model} uses provider ${second.name}, but only ${first.name} is configured`);
  return {
    name: first.name,
    model: first.model,
    settings: first.settings,
    async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
      try {
        return await first.generate(request);
      } catch (error) {
        if (!(error instanceof ProviderError) || !FALLBACK_KINDS.has(error.kind) || request.signal?.aborted) throw error;
        onFallback?.({ purpose: request.purpose, from: first.model, to: second.model, kind: error.kind });
        return second.generate(request);
      }
    },
  };
}

export interface GuardOptions {
  gate: BudgetGate;
  onCall: (record: LlmCallRecord) => void;
  retries?: RetryOptions;
  onFallback?: (event: FallbackEvent) => void;
  /** A call was not made because a limit would not allow it. */
  onRefusal?: () => void;
}

/**
 * The one way a provider is put to use: every attempt, on every model, is held against the limits,
 * priced and recorded under the model that runs it, and retried within bounds. A configured fallback
 * goes through all of the same, so it can cost money only where the first model could have.
 */
export function guardProvider(base: LlmProvider, options: GuardOptions): LlmProvider {
  const gate: BudgetGate = {
    hold: (model, input, output) =>
      options.gate.hold(model, input, output).catch((error: unknown) => {
        if (error instanceof ProviderError && error.kind === 'budget_exceeded') options.onRefusal?.();
        throw error;
      }),
  };
  const one = (p: LlmProvider) => withRetries(withBudget(withInstrumentation(p, options.onCall), gate), options.retries);
  return mapModels(base, (p) => (p.fallback ? withFallback(one(p), one(p.fallback), options.onFallback) : one(p)));
}
