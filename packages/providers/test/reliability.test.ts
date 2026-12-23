/** Phase 3 (2026-12-22 audit): what failed calls cost, monetary limits, conservative estimates. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BudgetTracker, chargeFor, DATA_END, DATA_START, estimateTokens, MockProvider, OpenAIProvider, withBudget, withInstrumentation, type GenerateRequest, type LlmCallRecord, type ProviderError } from '../src';

const Answer = z.object({ label: z.string(), score: z.number() });
const request = (overrides: Partial<GenerateRequest<z.infer<typeof Answer>>> = {}): GenerateRequest<z.infer<typeof Answer>> => ({
  purpose: 'test.answer',
  messages: [{ role: 'user', content: `${DATA_START}{}${DATA_END}` }],
  schema: Answer,
  schemaName: 'answer',
  maxOutputTokens: 100,
  timeoutMs: 1_000,
  ...overrides,
});
const handlers = { 'test.answer': () => ({ label: 'ok', score: 1 }) };
const worst = { inputTokens: 50, outputTokens: 100 };

describe('charging policy for finished requests', () => {
  it('reported usage is charged, sanitised', () => {
    expect(chargeFor({ inputTokens: 10, outputTokens: 4, estimated: false }, undefined, worst)).toEqual({ inputTokens: 10, outputTokens: 4, estimated: false });
    expect(chargeFor({ inputTokens: -1, outputTokens: 4, estimated: false }, { kind: 'invalid_output' }, worst)).toEqual({ inputTokens: 50, outputTokens: 4, estimated: true });
  });

  // Until the release review a server error cost nothing. It is now charged at the worst case (N408).
  it('refusals cost nothing; a server error or no answer at all costs the worst case', () => {
    for (const kind of ['rate_limited', 'auth', 'invalid_request', 'model_unavailable', 'context_too_large'] as const) expect(chargeFor(null, { kind }, worst)).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    expect(chargeFor(null, { kind: 'unavailable', status: 503 }, worst)).toEqual({ ...worst, estimated: true });
    for (const kind of ['timeout', 'network', 'aborted', 'unavailable'] as const) expect(chargeFor(null, { kind }, worst)).toEqual({ ...worst, estimated: true });
  });

  it('a timed-out request is charged its worst case', async () => {
    const tracker = new BudgetTracker({ maxRequests: 5, maxInputTokens: 1e6, maxOutputTokens: 1e6 });
    const provider = withBudget(new MockProvider({ handlers, faults: [{ fault: 'timeout', times: 1 }] }), tracker);
    await expect(provider.generate(request({ timeoutMs: 10 }))).rejects.toMatchObject({ kind: 'timeout' });
    expect(tracker.used).toMatchObject({ requests: 1, outputTokens: 100 });
    expect(tracker.used.inputTokens).toBeGreaterThan(0);
  });

  it('schema-invalid output still charges what the model produced', async () => {
    const tracker = new BudgetTracker({ maxRequests: 5, maxInputTokens: 1e6, maxOutputTokens: 1e6 });
    const records: LlmCallRecord[] = [];
    const provider = withBudget(withInstrumentation(new MockProvider({ handlers, faults: [{ fault: 'invalid_schema', times: 1 }] }), (r) => records.push(r)), tracker);
    await expect(provider.generate(request())).rejects.toMatchObject({ kind: 'invalid_output' });
    expect(tracker.used.outputTokens).toBeGreaterThan(0);
    expect(records[0]).toMatchObject({ status: 'failed', errorKind: 'invalid_output' });
    expect(records[0]!.outputTokens).toBeGreaterThan(0);
  });
});

describe('OpenAI: a processed request that then failed is charged its reported usage', () => {
  let server: Server;
  let baseUrl: string;
  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"label":"cut' }, finish_reason: 'length' }], usage: { prompt_tokens: 30, completion_tokens: 100 } }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('truncated output: the error carries usage and the budget charges it', async () => {
    const tracker = new BudgetTracker({ maxRequests: 5, maxInputTokens: 1e6, maxOutputTokens: 1e6 });
    const error = await withBudget(new OpenAIProvider({ apiKey: 'k', model: 'm', baseUrl }), tracker).generate(request()).catch((e: unknown) => e as ProviderError);
    expect(error).toMatchObject({ kind: 'invalid_output', details: { usage: { inputTokens: 30, outputTokens: 100, estimated: false } } });
    expect(tracker.used).toMatchObject({ requests: 1, inputTokens: 30, outputTokens: 100 });
  });
});

describe('monetary limits fail closed', () => {
  it('a cost limit without a price for the model refuses the call', async () => {
    const tracker = new BudgetTracker({ maxRequests: 5, maxInputTokens: 1e6, maxOutputTokens: 1e6, maxCostUsd: 1 }, { 'other-model': { inputPerMTok: 1, outputPerMTok: 1 } });
    let calls = 0;
    const inner = new MockProvider({ handlers });
    const provider = withBudget({ name: 'mock', model: 'unpriced', generate: (r) => (calls++, inner.generate(r)) }, tracker);
    const error = await provider.generate(request()).catch((e: unknown) => e as ProviderError);
    expect(error).toMatchObject({ kind: 'budget_exceeded', details: { issues: ['no price configured for the model'] } });
    expect(calls).toBe(0);
  });

  it('with a price, the limit counts the worst case of calls in flight', async () => {
    // 1 USD per million tokens each way; a call holds (input + 100 output) tokens.
    const tracker = new BudgetTracker({ maxRequests: 1_000, maxInputTokens: 1e9, maxOutputTokens: 1e9, maxCostUsd: 0.000_5 }, { m: { inputPerMTok: 1, outputPerMTok: 1 } });
    const inner = new MockProvider({ handlers });
    const provider = withBudget({ name: 'mock', model: 'm', generate: (r) => inner.generate(r) }, tracker);
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => provider.generate(request())));
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBeGreaterThan(0);
    expect(ok).toBeLessThan(10);
    expect(tracker.used.costUsd!).toBeLessThanOrEqual(0.000_5);
  });
});

describe('token estimates are deliberately high for non-Latin text', () => {
  it('ASCII is about 4 characters per token; other scripts one token per code unit', () => {
    expect(estimateTokens('a'.repeat(400))).toBe(100);
    expect(estimateTokens('中'.repeat(100))).toBe(100);
    expect(estimateTokens('😀')).toBe(2);
  });
});
