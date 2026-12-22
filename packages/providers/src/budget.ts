import { ProviderError, type ProviderErrorKind } from './errors';
import { estimateTokens, normalizeUsage, type GenerateRequest, type GenerateResult, type LlmProvider, type Usage } from './types';

/** Limits for one run. Every limit is checked before a call is sent, against its worst case. */
export interface Budget {
  maxRequests: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  /** Enforced only with a price for the model; without one, calls are refused (fail closed). */
  maxCostUsd?: number;
}

/** USD per million tokens, per model. Not shipped with defaults: prices change and must be configured. */
export type PriceTable = Record<string, { inputPerMTok: number; outputPerMTok: number }>;

export interface BudgetUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  /** null once a model without a configured price was used (cost then unknown). */
  costUsd: number | null;
}

/** Refusals that never reach the model: nothing to charge but the request. */
const REFUSED: ReadonlySet<ProviderErrorKind> = new Set(['rate_limited', 'auth', 'invalid_request', 'model_unavailable', 'context_too_large', 'budget_exceeded']);

export interface ChargeableFailure {
  kind: ProviderErrorKind;
  /** HTTP status of the provider's error response, when it answered with one. */
  status?: number;
}

/**
 * What one finished request costs in tokens:
 * - reported usage, sanitised with the worst case as fallback (E05);
 * - nothing for a request the provider refused, or answered with an error response;
 * - the worst case that was held when no answer arrived (timeout, dropped connection, cancellation
 *   in flight, unknown error), because the provider may have processed and billed it.
 */
export function chargeFor(usage: Usage | null | undefined, failure: ChargeableFailure | undefined, worstCase: { inputTokens: number; outputTokens: number }): Usage {
  if (usage) return normalizeUsage(usage, worstCase);
  if (failure && (REFUSED.has(failure.kind) || failure.status !== undefined)) return { inputTokens: 0, outputTokens: 0, estimated: true };
  return normalizeUsage(null, worstCase);
}

export function costOf(prices: PriceTable, model: string, usage: Pick<Usage, 'inputTokens' | 'outputTokens'>): number | null {
  const price = prices[model];
  return price ? (usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok) / 1_000_000 : null;
}

/**
 * One held reservation. settle() charges the finished request (see chargeFor) and releases the
 * hold. Only the first call counts; later calls do nothing (E04).
 */
export interface BudgetHold {
  settle(model: string, usage: Usage | null, failure?: ChargeableFailure): Promise<void>;
}

/**
 * Decides whether a call may be sent. The in-memory BudgetTracker serves one process; the worker
 * supplies a database-backed gate so a run's budget holds across workers.
 */
export interface BudgetGate {
  /** Holds the call's worst case, or throws ProviderError('budget_exceeded'). */
  hold(model: string, estimatedInput: number, maxOutput: number): Promise<BudgetHold>;
}

export class BudgetTracker implements BudgetGate {
  readonly used: BudgetUsage = { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  /** Held by calls in flight, so concurrent calls cannot together overrun a limit. */
  private readonly held = { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

  constructor(
    readonly budget: Budget,
    private readonly prices: PriceTable = {},
  ) {}

  costOf(model: string, usage: Pick<Usage, 'inputTokens' | 'outputTokens'>): number | null {
    return costOf(this.prices, model, usage);
  }

  /**
   * Holds the worst case of one call (its estimated input and its full output allowance) and throws
   * budget_exceeded if that, with what was used and what is held, could pass any limit. A cost limit
   * with no price for the model refuses the call: the limit could not be enforced (fail closed).
   * The returned function releases the hold.
   */
  reserve(model: string, estimatedInput: number, maxOutput: number): () => void {
    const b = this.budget;
    const cost = this.costOf(model, { inputTokens: estimatedInput, outputTokens: maxOutput });
    if (b.maxCostUsd !== undefined && cost === null) throw new ProviderError('budget_exceeded', { issues: ['no price configured for the model'] });
    const over =
      this.used.requests + this.held.requests + 1 > b.maxRequests ||
      this.used.inputTokens + this.held.inputTokens + estimatedInput > b.maxInputTokens ||
      this.used.outputTokens + this.held.outputTokens + maxOutput > b.maxOutputTokens ||
      (b.maxCostUsd !== undefined && (this.used.costUsd ?? Number.POSITIVE_INFINITY) + this.held.costUsd + (cost ?? 0) > b.maxCostUsd);
    if (over) throw new ProviderError('budget_exceeded');
    this.held.requests++;
    this.held.inputTokens += estimatedInput;
    this.held.outputTokens += maxOutput;
    this.held.costUsd += cost ?? 0;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held.requests--;
      this.held.inputTokens -= estimatedInput;
      this.held.outputTokens -= maxOutput;
      this.held.costUsd -= cost ?? 0;
    };
  }

  hold(model: string, estimatedInput: number, maxOutput: number): Promise<BudgetHold> {
    // reserve() throws synchronously; turn that into a rejected promise like any other gate.
    let release: () => void;
    try {
      release = this.reserve(model, estimatedInput, maxOutput);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    let settled = false;
    return Promise.resolve({
      settle: (settledModel, usage, failure) => {
        if (settled) return Promise.resolve();
        settled = true;
        release();
        this.record(settledModel, chargeFor(usage, failure, { inputTokens: estimatedInput, outputTokens: maxOutput }));
        return Promise.resolve();
      },
    });
  }

  /** Counts one request and its tokens. Malformed numbers count as zero here; settle() passes sanitised usage. */
  record(model: string, reported: Usage): void {
    const usage = normalizeUsage(reported, { inputTokens: 0, outputTokens: 0 });
    this.used.requests++;
    this.used.inputTokens += usage.inputTokens;
    this.used.outputTokens += usage.outputTokens;
    const cost = this.costOf(model, usage);
    this.used.costUsd = cost === null || this.used.costUsd === null ? null : this.used.costUsd + cost;
  }
}

/** Refuses calls that could exceed the run's budget, and charges what each call used. */
export function withBudget(provider: LlmProvider, gate: BudgetGate): LlmProvider {
  return {
    name: provider.name,
    model: provider.model,
    async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
      // A request that is already cancelled holds nothing and reaches no provider (E06).
      if (request.signal?.aborted) throw new ProviderError('aborted', { provider: provider.name });
      const estimated = estimateTokens(request.messages.map((m) => m.content).join('\n'));
      const hold = await gate.hold(provider.model, estimated, request.maxOutputTokens);
      let result: GenerateResult<T>;
      try {
        result = await provider.generate(request);
      } catch (error) {
        // A failed call still counts as a request; its tokens are charged by chargeFor.
        const pe = error instanceof ProviderError ? error : null;
        await hold.settle(provider.model, pe?.details.usage ?? null, pe ? { kind: pe.kind, status: pe.details.status } : { kind: 'network' });
        throw error;
      }
      // Charge under the model that was priced and held, not a name the provider reports back.
      await hold.settle(provider.model, result.usage);
      return result;
    },
  };
}
