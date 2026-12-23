import { ProviderError, type ProviderErrorKind } from './errors';
import { outputAllowance } from './settings';
import { normalizeUsage, reservationTokens, type GenerateRequest, type GenerateResult, type LlmProvider, type Usage } from './types';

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
  /** null once a call was made whose cost is not known (no price, or not a number). */
  costUsd: number | null;
}

/** Refusals that never reach the model: nothing to charge but the request. Everything else may have been processed. */
const REFUSED: ReadonlySet<ProviderErrorKind> = new Set(['rate_limited', 'auth', 'invalid_request', 'model_unavailable', 'context_too_large', 'budget_exceeded']);

export interface ChargeableFailure {
  kind: ProviderErrorKind;
  /** HTTP status of the provider's error response, when it answered with one. */
  status?: number;
}

/**
 * What one finished request costs in tokens:
 * - reported usage, sanitised with the worst case as fallback (E05);
 * - nothing for a request the provider refused before running the model (bad request, credentials,
 *   unknown model, too large, rate limited);
 * - the worst case that was held for everything else: no answer (timeout, dropped connection,
 *   cancellation in flight) and any server error, HTTP 500 included (N408). A server error does not
 *   say whether the model had already run, so the call may be on the bill. Too much charged only
 *   stops work early; too little would let a limit be passed without anyone noticing.
 */
export function chargeFor(usage: Usage | null | undefined, failure: ChargeableFailure | undefined, worstCase: { inputTokens: number; outputTokens: number }): Usage {
  if (usage) return normalizeUsage(usage, worstCase);
  if (failure && REFUSED.has(failure.kind)) return { inputTokens: 0, outputTokens: 0, estimated: true };
  return normalizeUsage(null, worstCase);
}

const isPrice = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;

/**
 * The configured price of a model, or null. Only the table's own entries count, so a model named
 * "constructor" or "__proto__" has no price unless one was configured, and every entry is checked
 * when it is used: a price that is not a finite, non-negative number is no price (M311).
 */
export function priceOf(prices: PriceTable, model: string): { inputPerMTok: number; outputPerMTok: number } | null {
  if (!Object.hasOwn(prices, model)) return null;
  const price = prices[model] as { inputPerMTok?: unknown; outputPerMTok?: unknown } | null | undefined;
  return price && isPrice(price.inputPerMTok) && isPrice(price.outputPerMTok) ? { inputPerMTok: price.inputPerMTok, outputPerMTok: price.outputPerMTok } : null;
}

/** What a call costs, or null when that is not known: no price, or an amount that is not a number. */
export function costOf(prices: PriceTable, model: string, usage: Pick<Usage, 'inputTokens' | 'outputTokens'>): number | null {
  const price = priceOf(prices, model);
  if (!price) return null;
  const cost = (usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok) / 1_000_000;
  // Infinity or NaN is not a cost (N407). As null it is refused wherever a cost limit applies.
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/**
 * The size of a reservation, checked before anything is held (M312). NaN, infinite and negative
 * amounts are refused: every comparison with NaN is false, so they would pass any limit. Fractions
 * round up.
 */
export function reservationSize(estimatedInput: number, maxOutput: number): { inputTokens: number; outputTokens: number } {
  for (const n of [estimatedInput, maxOutput]) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) throw new ProviderError('budget_exceeded', { issues: ['the reservation is not a valid number of tokens'] });
  }
  return { inputTokens: Math.ceil(estimatedInput), outputTokens: Math.ceil(maxOutput) };
}

const MANDATORY = ['maxRequests', 'maxInputTokens', 'maxOutputTokens'] as const;

/**
 * Limits must be finite and non-negative. A limit that is not a number would never be reached, and a
 * missing one would not limit anything (N406), so the three mandatory limits must be there. An
 * unknown name is refused too: it is a limit somebody meant to set.
 *
 * Only the budget's own properties count (F04). An inherited limit was read when limiting but not when
 * checking, so an inherited NaN limited nothing. Each limit is read once and the result is a frozen
 * copy: what was checked is what applies, whatever happens to the object afterwards.
 */
export function assertBudget(budget: Budget): Readonly<Budget> {
  if (typeof budget !== 'object' || budget === null) throw new RangeError('a budget is required');
  const names = Reflect.ownKeys(budget);
  for (const name of MANDATORY) if (!names.includes(name)) throw new RangeError(`budget limit ${name} is missing`);
  if (!names.includes('maxCostUsd') && 'maxCostUsd' in budget) throw new RangeError('budget limit maxCostUsd is inherited, so it would not be enforced');
  const checked: Partial<Record<keyof Budget, number>> = {};
  for (const name of names) {
    if (name !== 'maxCostUsd' && !(MANDATORY as readonly PropertyKey[]).includes(name)) throw new RangeError(`unknown budget limit ${String(name)}`);
    const value: unknown = budget[name as keyof Budget];
    if (value === undefined && name === 'maxCostUsd') continue;
    if (value === undefined) throw new RangeError(`budget limit ${String(name)} is missing`);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new RangeError(`budget limit ${String(name)} must be a finite, non-negative number`);
    checked[name as keyof Budget] = value;
  }
  return Object.freeze(checked as Budget);
}

/**
 * One held reservation. settle() charges the finished request (see chargeFor) and releases the
 * hold. Only the first call counts; later calls do nothing (E04).
 */
export interface BudgetHold {
  settle(model: string, usage: Usage | null, failure?: ChargeableFailure): Promise<void>;
  /** Gives the reservation back uncharged, for a request that was never sent (M313). */
  release(): Promise<void>;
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

  readonly budget: Readonly<Budget>;

  constructor(
    budget: Budget,
    private readonly prices: PriceTable = {},
  ) {
    this.budget = assertBudget(budget);
  }

  costOf(model: string, usage: Pick<Usage, 'inputTokens' | 'outputTokens'>): number | null {
    return costOf(this.prices, model, usage);
  }

  /**
   * Holds the worst case of one call (its estimated input and its full output allowance) and throws
   * budget_exceeded if that, with what was used and what is held, could pass any limit. A cost limit
   * with no price for the model refuses the call: the limit could not be enforced (fail closed).
   * The returned function releases the hold.
   */
  reserve(model: string, requestedInput: number, requestedOutput: number): () => void {
    const { inputTokens: estimatedInput, outputTokens: maxOutput } = reservationSize(requestedInput, requestedOutput);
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
      release: () => {
        if (!settled) {
          settled = true;
          release();
        }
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
    settings: provider.settings,
    async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
      // A request that is already cancelled holds nothing and reaches no provider (E06).
      if (request.signal?.aborted) throw new ProviderError('aborted', { provider: provider.name });
      const hold = await gate.hold(provider.model, reservationTokens(request), outputAllowance(provider, request));
      // Reserving can take time (a database gate). A request cancelled meanwhile is never sent, so
      // the provider cannot bill it and nothing is charged (M313).
      if (request.signal?.aborted) {
        await hold.release();
        throw new ProviderError('aborted', { provider: provider.name });
      }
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
