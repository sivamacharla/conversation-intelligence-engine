/** Final validation finding F04: budget limits that come from somewhere else than the budget itself. */
import { describe, expect, it } from 'vitest';
import { assertBudget, BudgetTracker, ProviderError, type Budget } from '../src';

const good = { maxRequests: 2, maxInputTokens: 1_000, maxOutputTokens: 1_000 };
const inherit = (parent: object, own: object = {}) => Object.assign(Object.create(parent) as object, own) as Budget;

describe('F04 inherited budget properties', () => {
  it.each<[string, Budget]>([
    ['an invalid inherited limit', inherit({ ...good, maxRequests: Number.NaN })],
    ['one invalid inherited limit among valid own ones', inherit({ maxOutputTokens: Number.POSITIVE_INFINITY }, { maxRequests: 2, maxInputTokens: 1_000 })],
    ['valid limits, all inherited', inherit(good)],
    ['an inherited cost limit that would be ignored', inherit({ maxCostUsd: 1 }, good)],
    ['a limit hidden from enumeration', Object.defineProperty({ ...good }, 'maxRequests', { value: Number.NaN, enumerable: false })],
  ])('%s: refused', (_name, budget) => {
    expect(() => assertBudget(budget)).toThrow(RangeError);
    expect(() => new BudgetTracker(budget)).toThrow(RangeError);
  });
  it('a limit on Object.prototype neither replaces a missing one nor adds one', () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.maxRequests = 1e9;
    try {
      expect(() => new BudgetTracker({ maxInputTokens: 1, maxOutputTokens: 1 } as Budget)).toThrow('maxRequests');
    } finally {
      delete proto.maxRequests;
    }
  });
  it('limits are taken once: changing the object afterwards, or a getter that changes its mind, changes nothing', () => {
    const budget = { ...good };
    const t = new BudgetTracker(budget);
    budget.maxRequests = Number.NaN;
    (budget as Partial<Budget>).maxInputTokens = undefined;
    for (let i = 0; i < 2; i++) t.reserve('m', 1, 1);
    expect(() => t.reserve('m', 1, 1)).toThrow(ProviderError);
    let reads = 0;
    const shifty = { maxInputTokens: 1_000, maxOutputTokens: 1_000, get maxRequests() { return reads++ ? Number.NaN : 1; } };
    const s = new BudgetTracker(shifty);
    s.reserve('m', 1, 1);
    expect(() => s.reserve('m', 1, 1)).toThrow(ProviderError);
  });
  it('objects without a prototype and frozen ones are ordinary budgets', () => {
    expect(() => new BudgetTracker(Object.assign(Object.create(null) as object, good))).not.toThrow();
    expect(() => new BudgetTracker(Object.freeze({ ...good, maxCostUsd: 1 }))).not.toThrow();
  });
});
