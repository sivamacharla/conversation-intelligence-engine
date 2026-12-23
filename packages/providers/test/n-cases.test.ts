/** Release-hardening cases for budgets: N405-N408. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BudgetTracker, chargeFor, costOf, errorFromStatus, estimateTokens, ProviderError, withBudget, type Budget, type GenerateRequest, type GenerateResult, type LlmProvider, type PriceTable, type Usage } from '../src';

const limits: Budget = { maxRequests: 100, maxInputTokens: 10_000, maxOutputTokens: 10_000 };
const prices: PriceTable = { m: { inputPerMTok: 1_000, outputPerMTok: 1_000 } };
const request = (over: Partial<GenerateRequest<unknown>> = {}): GenerateRequest<unknown> => ({ purpose: 'test', messages: [{ role: 'user', content: 'hello there' }], schema: z.object({}), schemaName: 's', maxOutputTokens: 100, timeoutMs: 1_000, ...over });
const reporting = (usage: Usage): LlmProvider & { calls: number } => ({
  name: 'openai',
  model: 'm',
  calls: 0,
  generate<T>(): Promise<GenerateResult<T>> {
    this.calls++;
    return Promise.resolve({ output: {} as T, usage, provider: 'openai', model: 'm', latencyMs: 1, requestId: null, attempts: 1 });
  },
});
const failing = (error: ProviderError): LlmProvider => ({ name: 'openai', model: 'm', generate: () => Promise.reject(error) });
const refused = { kind: 'budget_exceeded' };

describe('N405 a call uses more than was reserved for it', () => {
  it('everything it used is charged, and the next call is refused', async () => {
    const budget = new BudgetTracker({ ...limits, maxOutputTokens: 150, maxCostUsd: 1 }, prices);
    const provider = reporting({ inputTokens: 700, outputTokens: 900, estimated: false });
    const p = withBudget(provider, budget);
    await p.generate(request());
    expect(budget.used).toEqual({ requests: 1, inputTokens: 700, outputTokens: 900, costUsd: 1.6 });
    await expect(p.generate(request({ maxOutputTokens: 1 }))).rejects.toMatchObject(refused);
    expect(provider.calls).toBe(1);
  });
  it('the reservation counts everything that is sent, so the output schema is included', async () => {
    const schema = z.object(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`a_rather_long_field_name_${i}`, z.string().describe('What this field means, explained in a sentence.')])));
    const sent = JSON.stringify(z.toJSONSchema(schema));
    let held = 0;
    const p = withBudget(reporting({ inputTokens: 1, outputTokens: 1, estimated: false }), {
      hold: (_m, input) => {
        held = input;
        return Promise.resolve({ settle: () => Promise.resolve(), release: () => Promise.resolve() });
      },
    });
    await p.generate(request({ schema }));
    expect(held).toBeGreaterThanOrEqual(estimateTokens(sent));
  });
  it('ids and numbers split into many tokens: a UUID is reserved as more than 20, not as 36 letters (9)', async () => {
    let held = 0;
    const p = withBudget(reporting({ inputTokens: 1, outputTokens: 1, estimated: false }), {
      hold: (_m, input) => {
        held = input;
        return Promise.resolve({ settle: () => Promise.resolve(), release: () => Promise.resolve() });
      },
    });
    await p.generate(request({ messages: [{ role: 'user', content: Array.from({ length: 100 }, () => '7c2ccdb5-437a-4573-a79d-7bb9b08aa5e1').join(' ') }] }));
    expect(held).toBeGreaterThanOrEqual(2_000);
  });
  it('an absurd count is charged as a very large one: it blocks the budget and still fits the database', () => {
    const c = chargeFor({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1e12, estimated: false }, undefined, { inputTokens: 1, outputTokens: 1 });
    expect(c.inputTokens).toBeGreaterThanOrEqual(10_000_000);
    expect(c.inputTokens + c.outputTokens).toBeLessThan(2 ** 31);
    expect(c.estimated).toBe(true);
  });
});

describe('N406 a budget without one of its limits', () => {
  it.each(['maxRequests', 'maxInputTokens', 'maxOutputTokens'] as const)('missing %s is refused, not unlimited', (key) => {
    const partial: Record<string, unknown> = { ...limits };
    delete partial[key];
    expect(() => new BudgetTracker(partial as unknown as Budget)).toThrow(key);
    expect(() => new BudgetTracker({ ...limits, [key]: undefined })).toThrow(key);
    expect(() => new BudgetTracker({ ...limits, [key]: null })).toThrow(key);
  });
  it('an empty budget, no budget at all and a misspelt limit are refused', () => {
    for (const b of [{}, null, undefined, { ...limits, maxCostUSD: 5 }]) expect(() => new BudgetTracker(b as Budget)).toThrow(RangeError);
  });
  it('the cost limit stays optional', () => {
    expect(() => new BudgetTracker(limits)).not.toThrow();
    expect(() => new BudgetTracker({ ...limits, maxCostUsd: undefined })).not.toThrow();
  });
});

describe('N407 a price that multiplies to infinity', () => {
  const huge: PriceTable = { m: { inputPerMTok: Number.MAX_VALUE, outputPerMTok: Number.MAX_VALUE } };
  it('has no usable cost', () => {
    expect(costOf(huge, 'm', { inputTokens: 1_000, outputTokens: 1_000 })).toBeNull();
    expect(costOf(huge, 'm', { inputTokens: Number.NaN, outputTokens: 1 })).toBeNull();
    expect(costOf(prices, 'm', { inputTokens: 500, outputTokens: 500 })).toBe(1);
  });
  it('with a cost limit the call is refused; without one the total is unknown, never NaN', async () => {
    const provider = reporting({ inputTokens: 10, outputTokens: 10, estimated: false });
    await expect(withBudget(provider, new BudgetTracker({ ...limits, maxCostUsd: 1e300 }, huge)).generate(request())).rejects.toMatchObject(refused);
    const open = new BudgetTracker(limits, huge);
    const p = withBudget(provider, open);
    await Promise.all([p.generate(request()), p.generate(request())]);
    expect(open.used.costUsd).toBeNull();
    expect(JSON.parse(JSON.stringify(open))).toMatchObject({ held: { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } });
  });
  it('actual usage whose cost cannot be computed closes a budget that has a cost limit', async () => {
    const p: PriceTable = { m: { inputPerMTok: 1e306, outputPerMTok: 0 } };
    const budget = new BudgetTracker({ ...limits, maxInputTokens: 1e9, maxCostUsd: Number.MAX_VALUE }, p);
    await withBudget(reporting({ inputTokens: 1e9, outputTokens: 0, estimated: false }), budget).generate(request());
    expect(budget.used.costUsd).toBeNull();
    expect(() => budget.reserve('m', 1, 1)).toThrow(ProviderError);
  });
});

describe('N408 what a failed call without reported usage costs', () => {
  const worst = { inputTokens: 40, outputTokens: 100 };
  const charge = (status: number) => {
    const e = errorFromStatus(status, null, 'openai');
    const c = chargeFor(undefined, { kind: e.kind, status }, worst);
    return c.inputTokens + c.outputTokens;
  };
  it('a server error may come after the model ran: the worst case is charged', () => {
    for (const status of [500, 502, 503, 504, 529, 408]) expect([status, charge(status)]).toEqual([status, 140]);
  });
  it('a refusal comes before the model runs: nothing is charged', () => {
    for (const status of [400, 401, 403, 404, 413, 422, 429]) expect([status, charge(status)]).toEqual([status, 0]);
  });
  it('an answer nobody can classify is charged', () => {
    // Amazon Bedrock reports a model error as HTTP 424, which this project maps to "network".
    expect(chargeFor(undefined, { kind: 'network', status: 424 }, worst)).toMatchObject(worst);
    expect(chargeFor(undefined, { kind: 'invalid_output', status: 200 }, worst)).toMatchObject(worst);
  });
  it('usage that came with the error is used instead', () => {
    expect(chargeFor({ inputTokens: 3, outputTokens: 0, estimated: false }, { kind: 'unavailable', status: 500 }, worst)).toEqual({ inputTokens: 3, outputTokens: 0, estimated: false });
  });
  it('through the budget: repeated server errors use it up instead of being free', async () => {
    const budget = new BudgetTracker({ ...limits, maxOutputTokens: 300 });
    const p = withBudget(failing(errorFromStatus(500, null, 'openai')), budget);
    for (let i = 0; i < 3; i++) await expect(p.generate(request())).rejects.toMatchObject({ kind: 'unavailable' });
    expect(budget.used).toMatchObject({ requests: 3, outputTokens: 300 });
    await expect(p.generate(request())).rejects.toMatchObject(refused);
  });
});
