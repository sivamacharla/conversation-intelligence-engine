import { ProviderError } from './errors';
import { estimateTokens, type GenerateRequest, type GenerateResult, type LlmProvider, type Usage } from './types';

/** Limits for one run. Every limit is checked before a call is sent, using an estimate. */
export interface Budget {
  maxRequests: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  /** Only enforced when a price table is configured for the model. */
  maxCostUsd?: number;
}

/** USD per million tokens, per model. Not shipped with defaults: prices change and must be configured. */
export type PriceTable = Record<string, { inputPerMTok: number; outputPerMTok: number }>;

export interface BudgetUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  /** null when no price is configured for a model that was used. */
  costUsd: number | null;
}

/** One held reservation. settle() is called exactly once, with the reported usage or null on failure. */
export interface BudgetHold {
  settle(model: string, usage: Usage | null): Promise<void>;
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
    const price = this.prices[model];
    return price ? (usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok) / 1_000_000 : null;
  }

  /**
   * Holds the worst case of one call (its estimated input and its full output allowance) and
   * throws budget_exceeded if that, with what was used and what is held, could pass any limit.
   * The returned function releases the hold; call it exactly once, after recording usage or on failure.
   */
  reserve(model: string, estimatedInput: number, maxOutput: number): () => void {
    const b = this.budget;
    const cost = this.costOf(model, { inputTokens: estimatedInput, outputTokens: maxOutput }) ?? 0;
    const over =
      this.used.requests + this.held.requests + 1 > b.maxRequests ||
      this.used.inputTokens + this.held.inputTokens + estimatedInput > b.maxInputTokens ||
      this.used.outputTokens + this.held.outputTokens + maxOutput > b.maxOutputTokens ||
      (b.maxCostUsd !== undefined && this.used.costUsd !== null && this.used.costUsd + this.held.costUsd + cost > b.maxCostUsd);
    if (over) throw new ProviderError('budget_exceeded');
    this.held.requests++;
    this.held.inputTokens += estimatedInput;
    this.held.outputTokens += maxOutput;
    this.held.costUsd += cost;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held.requests--;
      this.held.inputTokens -= estimatedInput;
      this.held.outputTokens -= maxOutput;
      this.held.costUsd -= cost;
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
    return Promise.resolve({
      settle: (settledModel, usage) => {
        release();
        this.record(settledModel, usage ?? { inputTokens: 0, outputTokens: 0, estimated: true });
        return Promise.resolve();
      },
    });
  }

  /** A failed call still counts as a request (a provider may bill it); tokens count only when reported. */
  record(model: string, usage: Usage): void {
    this.used.requests++;
    this.used.inputTokens += usage.inputTokens;
    this.used.outputTokens += usage.outputTokens;
    const cost = this.costOf(model, usage);
    this.used.costUsd = cost === null || this.used.costUsd === null ? null : this.used.costUsd + cost;
  }
}

/** Refuses calls that could exceed the run's budget, and records what each call used. */
export function withBudget(provider: LlmProvider, gate: BudgetGate): LlmProvider {
  return {
    name: provider.name,
    model: provider.model,
    async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
      const estimated = estimateTokens(request.messages.map((m) => m.content).join('\n'));
      const hold = await gate.hold(provider.model, estimated, request.maxOutputTokens);
      let result: GenerateResult<T>;
      try {
        result = await provider.generate(request);
      } catch (error) {
        // A failed call still counts as a request (a provider may bill it); no tokens were reported.
        await hold.settle(provider.model, null);
        throw error;
      }
      await hold.settle(result.model, result.usage);
      return result;
    },
  };
}
