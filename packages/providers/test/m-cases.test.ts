/** Independent audit cases M311-M314 (audit of bad1d6b): pricing, reservations, cancellation, Unicode. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BudgetTracker, costOf, parseStructured, ProviderError, withBudget, type BudgetGate, type GenerateRequest, type LlmProvider, type PriceTable } from '../src';

const request = (signal?: AbortSignal): GenerateRequest<unknown> => ({ purpose: 'test', messages: [{ role: 'user', content: 'hi' }], schema: z.unknown(), schemaName: 's', maxOutputTokens: 10, timeoutMs: 1_000, signal });
const provider = (onCall: () => void): LlmProvider => ({
  name: 'mock',
  model: 'm',
  generate: <T>() => {
    onCall();
    return Promise.resolve({ output: {} as T, usage: { inputTokens: 1, outputTokens: 1, estimated: false }, provider: 'mock' as const, model: 'm', latencyMs: 1, requestId: null, attempts: 1 });
  },
});
const LIMITS = { maxRequests: 10, maxInputTokens: 1_000, maxOutputTokens: 1_000 };

describe('M311 model names that are Object.prototype members have no price', () => {
  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'])('%s', (model) => {
    const prices: PriceTable = { real: { inputPerMTok: 1, outputPerMTok: 1 } };
    expect(costOf(prices, model, { inputTokens: 1_000, outputTokens: 1_000 })).toBeNull();
    expect(() => new BudgetTracker({ ...LIMITS, maxCostUsd: 1 }, prices).reserve(model, 1, 1)).toThrow(ProviderError);
  });
  it.each([[Number.NaN, 1], [1, Number.POSITIVE_INFINITY], [-1, 1], [undefined, 1], ['1', 1]])('a malformed price entry (%s, %s) is no price, never NaN or negative', (inputPerMTok, outputPerMTok) => {
    const prices = { m: { inputPerMTok, outputPerMTok } } as unknown as PriceTable;
    expect(costOf(prices, 'm', { inputTokens: 1_000, outputTokens: 1_000 })).toBeNull();
  });
});

describe('M312 reservations and limits must be real numbers', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1])('a reservation of %s tokens is refused and holds nothing', async (bad) => {
    const t = new BudgetTracker(LIMITS);
    await expect(t.hold('m', bad, 1)).rejects.toBeInstanceOf(ProviderError);
    await expect(t.hold('m', 1, bad)).rejects.toBeInstanceOf(ProviderError);
    // Nothing leaked: the full budget is still available, and no more than that.
    t.reserve('m', 1_000, 1_000)();
    expect(() => t.reserve('m', 1_001, 1)).toThrow(ProviderError);
  });
  it('a fractional reservation is rounded up, so it cannot slip under a limit', () => {
    const t = new BudgetTracker({ ...LIMITS, maxInputTokens: 10 });
    expect(() => t.reserve('m', 10.2, 1)).toThrow(ProviderError);
    t.reserve('m', 9.2, 1);
    expect(() => t.reserve('m', 1, 1)).toThrow(ProviderError);
  });
  it.each(['maxRequests', 'maxInputTokens', 'maxOutputTokens', 'maxCostUsd'] as const)('a %s limit that is not a number is refused, not treated as unlimited', (key) => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) expect(() => new BudgetTracker({ ...LIMITS, [key]: bad }, { m: { inputPerMTok: 1, outputPerMTok: 1 } })).toThrow();
  });
});

describe('M313 cancelling while the budget is being reserved', () => {
  it('prevents the provider call and returns the reservation without charging it', async () => {
    const tracker = new BudgetTracker(LIMITS);
    const controller = new AbortController();
    const slowGate: BudgetGate = {
      hold: async (model, input, output) => {
        const hold = await tracker.hold(model, input, output);
        controller.abort();
        return hold;
      },
    };
    let calls = 0;
    await expect(withBudget(provider(() => calls++), slowGate).generate(request(controller.signal))).rejects.toMatchObject({ kind: 'aborted' });
    expect(calls).toBe(0);
    expect(tracker.used).toEqual({ requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
    expect(() => tracker.reserve('m', 1_000, 1_000)).not.toThrow();
  });
});

describe('M314 malformed Unicode in model output', () => {
  it('is repaired before anything can store it', () => {
    const out = parseStructured('{"a":"x\\ud83d y","b":["\\ude00"],"c":{"d":"ok \\ud83d\\ude00"}}', z.object({ a: z.string(), b: z.array(z.string()), c: z.object({ d: z.string() }) }), 'mock');
    expect(out.a.isWellFormed()).toBe(true);
    expect(out.b[0]!.isWellFormed()).toBe(true);
    expect(out.c.d).toBe('ok \u{1F600}');
  });
});
