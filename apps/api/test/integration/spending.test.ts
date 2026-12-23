/** Organization spending limits (Phase 9) on real PostgreSQL: concurrency, exactly-once settlement, crashes, no silent spending. */
import type { SeededTenant } from '@cie/db';
import { expireReservations, organizationGate, setSpendingLimits, spendingSummary } from '@cie/db';
import { allGates, BudgetTracker, ProviderError, type PriceTable } from '@cie/providers';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, db, get, HARBOR, login, resetData } from './helpers';

let app: FastifyInstance;
let harbor: SeededTenant;
let cedar: SeededTenant;
/** $1 per 1,000 tokens each way: a call of 500 + 500 tokens costs $1 at worst. */
const prices: PriceTable = { m: { inputPerMTok: 1_000, outputPerMTok: 1_000 } };
const admin = () => Object.values(harbor.users).find((u) => u.role === 'admin')!.userId;
const gate = (o: Partial<Parameters<typeof organizationGate>[1]> = {}) => organizationGate(db(), { organizationId: harbor.organizationId, provider: 'openai', prices, ...o });
const limit = (dailyCostUsd: number, monthlyCostUsd: number) => setSpendingLimits(db(), harbor.organizationId, admin(), { dailyCostUsd, monthlyCostUsd });
const usage = () => spendingSummary(db(), harbor.organizationId);
const refused = (p: Promise<unknown>, issue: string) => expect(p).rejects.toMatchObject({ kind: 'budget_exceeded', details: { issues: [issue] } });

beforeAll(async () => {
  app = (await createTestApp()).app;
});
beforeEach(async () => {
  const t = await resetData();
  harbor = t.harborview!;
  cedar = t['cedar-ridge']!;
});
afterAll(async () => {
  await app.close();
});

describe('holding', () => {
  it('without limits every paid call is refused, and so is a model without a price', async () => {
    await refused(gate().hold('m', 1, 1), 'paid model calls are not enabled: no spending limits are set');
    await limit(100, 100);
    await refused(gate().hold('unknown', 1, 1), 'no price configured for the model');
    await refused(gate().hold('constructor', 1, 1), 'no price configured for the model');
    expect(await usage()).toMatchObject({ day: { requests: 0, costUsd: 0 }, held: { calls: 0 } });
  });

  it('fifty concurrent calls never pass the daily limit together', async () => {
    await limit(10, 100);
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => gate().hold('m', 500, 500)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ProviderError);
    expect(await usage()).toMatchObject({ day: { requests: 10, costUsd: 10 }, month: { requests: 10, costUsd: 10 }, held: { calls: 10, costUsd: 10 } });
  });

  it('the monthly limit holds across days, and a refusal leaves no trace in the daily total', async () => {
    await limit(5, 8);
    const on = (day: string) => gate({ now: () => new Date(`${day}T12:00:00Z`) });
    for (let i = 0; i < 5; i++) await on('2026-11-03').hold('m', 500, 500);
    await refused(on('2026-11-03').hold('m', 500, 500), 'daily spending limit');
    for (let i = 0; i < 3; i++) await on('2026-11-04').hold('m', 500, 500);
    await refused(on('2026-11-04').hold('m', 500, 500), 'monthly spending limit');
    expect((await spendingSummary(db(), harbor.organizationId, new Date('2026-11-04T13:00:00Z'))).day).toMatchObject({ requests: 3, costUsd: 3 });
    // A new month starts from zero.
    await on('2026-12-01').hold('m', 500, 500);
  });

  it("one organization's spending does not touch another's", async () => {
    await limit(1, 1);
    await setSpendingLimits(db(), cedar.organizationId, admin(), { dailyCostUsd: 1, monthlyCostUsd: 1 });
    await gate().hold('m', 500, 500);
    await gate({ organizationId: cedar.organizationId }).hold('m', 500, 500);
    await refused(gate().hold('m', 1, 1), 'daily spending limit');
  });
});

describe('settling', () => {
  it('charges what was used, once, however often it is called', async () => {
    await limit(10, 10);
    const h = await gate().hold('m', 500, 500);
    await Promise.all(Array.from({ length: 5 }, () => h.settle('m', { inputTokens: 100, outputTokens: 50, estimated: false })));
    await h.release();
    expect(await usage()).toMatchObject({ day: { requests: 1, tokens: 150, costUsd: 0.15 }, held: { calls: 0 } });
  });
  it('a call that was never sent costs nothing; one that was refused by the provider costs nothing but counts', async () => {
    await limit(10, 10);
    await (await gate().hold('m', 500, 500)).release();
    await (await gate().hold('m', 500, 500)).settle('m', null, { kind: 'rate_limited', status: 429 });
    expect(await usage()).toMatchObject({ day: { requests: 1, tokens: 0, costUsd: 0 } });
  });
  it('a call cancelled or timed out in flight is charged its worst case', async () => {
    await limit(10, 10);
    await (await gate().hold('m', 500, 500)).settle('m', null, { kind: 'timeout' });
    await (await gate().hold('m', 500, 500)).settle('m', null, { kind: 'aborted' });
    expect((await usage()).day.costUsd).toBe(2);
  });
  it('a reservation left by a dead process stays counted, then settles at its worst case exactly once, until the call reports after all', async () => {
    await limit(10, 10);
    const abandoned = await gate({ ttlMs: -1 }).hold('m', 500, 500);
    expect((await usage()).held.calls).toBe(1);
    const swept = await Promise.all(Array.from({ length: 6 }, () => expireReservations(db())));
    expect(swept.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await usage()).toMatchObject({ day: { requests: 1, costUsd: 1 }, held: { calls: 0 } });
    // The process was only slow. What it really used replaces the assumption (P411; before, it was ignored).
    await abandoned.settle('m', { inputTokens: 1, outputTokens: 1, estimated: false });
    expect(await usage()).toMatchObject({ day: { requests: 1, costUsd: 0.002 }, held: { calls: 0 } });
  });
  it('when the second of two gates refuses, the first gets its reservation back', async () => {
    await limit(0.5, 0.5);
    const tracker = new BudgetTracker({ maxRequests: 1, maxInputTokens: 1_000, maxOutputTokens: 1_000 });
    await refused(allGates(tracker, gate()).hold('m', 500, 500), 'daily spending limit');
    expect(() => tracker.reserve('m', 1_000, 1_000)).not.toThrow();
    expect(tracker.used.requests).toBe(0);
  });
});

describe('API', () => {
  const send = (token: string, payload: object) => app.inject({ method: 'POST', url: '/v1/usage/limits', payload, headers: { authorization: `Bearer ${token}` } });
  it('only administrators see and set limits, and setting them is audited', async () => {
    for (const email of [HARBOR.analyst, HARBOR.viewer, 'approver@harborview.example']) {
      const token = await login(app, email);
      expect((await get(app, token, '/v1/usage')).statusCode).toBe(403);
      expect((await send(token, { dailyCostUsd: 1, monthlyCostUsd: 1 })).statusCode).toBe(403);
    }
    const token = await login(app, HARBOR.admin);
    expect((await get(app, token, '/v1/usage')).json()).toMatchObject({ limits: null });
    expect((await send(token, { dailyCostUsd: 2, monthlyCostUsd: 20 })).json()).toMatchObject({ limits: { dailyCostUsd: 2, monthlyCostUsd: 20 } });
    for (const bad of [{ dailyCostUsd: 5, monthlyCostUsd: 1 }, { dailyCostUsd: -1, monthlyCostUsd: 1 }, { dailyCostUsd: 1 }, { dailyCostUsd: '1', monthlyCostUsd: 1 }]) expect((await send(token, bad)).statusCode).toBe(422);
    expect(await db().auditEvent.count({ where: { action: 'spending_limits_set', organizationId: harbor.organizationId } })).toBe(1);
    expect(await db().organizationLimits.count({ where: { organizationId: cedar.organizationId } })).toBe(0);
  });

  it('a configured paid provider makes no call until limits are set, on any path', async () => {
    const paid = await createTestApp({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'test-only-placeholder', OPENAI_MODEL: 'm', OPENAI_BASE_URL: 'http://127.0.0.1:1', LLM_PRICES: JSON.stringify(prices) });
    try {
      const token = await login(paid.app, HARBOR.admin);
      const post = (url: string, payload: object, extra = {}) => paid.app.inject({ method: 'POST', url, payload, headers: { authorization: `Bearer ${token}`, ...extra } });
      const thread = (await post('/v1/chat/threads', {})).json<{ id: string }>().id;
      expect((await post(`/v1/chat/threads/${thread}/messages`, { question: 'Topics?' })).statusCode).toBe(403);
      expect((await post('/v1/analysis/runs', { scope: { latest: 5 }, budget: { maxRequests: 1, maxTokens: 1_000 } }, { 'idempotency-key': 'spend-0001' })).statusCode).toBe(403);
      expect(await db().llmReservation.count()).toBe(0);
    } finally {
      await paid.app.close();
    }
  });
});
