/**
 * Independent edge cases E04-E09 (2026-12-22 audit). Each test states the correct behaviour; they
 * were written before the fixes and failed against fbd16b8 where noted in the QA report.
 */
import { getEventListeners } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BedrockProvider,
  BudgetTracker,
  DATA_END,
  DATA_START,
  MockProvider,
  normalizeUsage,
  OpenAIProvider,
  parseStructured,
  ProviderError,
  withBudget,
  withRetries,
  type GenerateRequest,
  type LlmProvider,
} from '../src';

const Answer = z.object({ label: z.string(), score: z.number() });
const request = (overrides: Partial<GenerateRequest<z.infer<typeof Answer>>> = {}): GenerateRequest<z.infer<typeof Answer>> => ({
  purpose: 'test.answer',
  messages: [{ role: 'user', content: `${DATA_START}{}${DATA_END}` }],
  schema: Answer,
  schemaName: 'answer',
  maxOutputTokens: 100,
  timeoutMs: 2_000,
  ...overrides,
});
const handlers = { 'test.answer': () => ({ label: 'ok', score: 1 }) };
const kindOf = async (p: Promise<unknown>) => ((await p.then(() => null, (e: unknown) => e)) as ProviderError | null)?.kind ?? 'resolved';

describe('E04 a budget hold settles once', () => {
  it('settling the same hold twice records the usage once', async () => {
    const tracker = new BudgetTracker({ maxRequests: 10, maxInputTokens: 10_000, maxOutputTokens: 10_000 });
    const hold = await tracker.hold('m', 100, 100);
    await hold.settle('m', { inputTokens: 40, outputTokens: 20, estimated: false });
    await hold.settle('m', { inputTokens: 40, outputTokens: 20, estimated: false });
    await hold.settle('m', null);
    expect(tracker.used).toMatchObject({ requests: 1, inputTokens: 40, outputTokens: 20 });
    // The hold is released exactly once: the whole budget is available again apart from what was used.
    await expect(tracker.hold('m', 10_000 - 40, 10_000 - 20)).resolves.toBeDefined();
  });
});

describe('E05 malformed usage is handled conservatively', () => {
  const fallback = { inputTokens: 300, outputTokens: 100 };

  it.each([
    ['negative', { inputTokens: -50, outputTokens: 10 }],
    ['NaN', { inputTokens: Number.NaN, outputTokens: 10 }],
    ['infinite', { inputTokens: 10, outputTokens: Number.POSITIVE_INFINITY }],
    ['string', { inputTokens: '12' as unknown as number, outputTokens: 10 }],
    ['missing', { outputTokens: 10 } as unknown as { inputTokens: number; outputTokens: number }],
    ['too large', { inputTokens: Number.MAX_SAFE_INTEGER + 2, outputTokens: 10 }],
  ])('%s values fall back to the reserved worst case and are marked estimated', (_name, raw) => {
    const u = normalizeUsage(raw, fallback);
    expect(Number.isSafeInteger(u.inputTokens) && u.inputTokens >= 0).toBe(true);
    expect(Number.isSafeInteger(u.outputTokens) && u.outputTokens >= 0).toBe(true);
    expect(u.estimated).toBe(true);
    expect(u.inputTokens + u.outputTokens).toBeGreaterThanOrEqual(Math.min(fallback.inputTokens, fallback.outputTokens));
  });

  it('fractional values round up; valid values pass through unchanged', () => {
    expect(normalizeUsage({ inputTokens: 10.2, outputTokens: 3.5 }, fallback)).toEqual({ inputTokens: 11, outputTokens: 4, estimated: true });
    expect(normalizeUsage({ inputTokens: 10, outputTokens: 3, estimated: false }, fallback)).toEqual({ inputTokens: 10, outputTokens: 3, estimated: false });
  });

  it('a budget never goes down because a provider reported negative usage', async () => {
    const tracker = new BudgetTracker({ maxRequests: 10, maxInputTokens: 10_000, maxOutputTokens: 10_000 });
    await tracker.hold('m', 10, 10).then((h) => h.settle('m', { inputTokens: 100, outputTokens: 100, estimated: false }));
    await tracker.hold('m', 10, 10).then((h) => h.settle('m', { inputTokens: -5_000, outputTokens: Number.NaN, estimated: false }));
    expect(tracker.used.inputTokens).toBeGreaterThanOrEqual(100);
    expect(tracker.used.outputTokens).toBeGreaterThanOrEqual(100);
    expect(Number.isFinite(tracker.used.inputTokens + tracker.used.outputTokens)).toBe(true);
  });

  describe('providers normalise what they report', () => {
    let server: Server;
    let baseUrl: string;
    let usage: unknown;
    beforeAll(async () => {
      server = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        // A string is sent as raw JSON, so values JSON.stringify cannot write (1e400) reach the client as a provider would send them.
        const body = JSON.stringify({ choices: [{ message: { content: '{"label":"x","score":1}' }, finish_reason: 'stop' }], usage: '__USAGE__' });
        res.end(body.replace('"__USAGE__"', typeof usage === 'string' ? usage : JSON.stringify(usage)));
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    it.each([
      [{ prompt_tokens: -3, completion_tokens: 5 }],
      [{ prompt_tokens: 'many', completion_tokens: 5 }],
      ['{"prompt_tokens": 1e400, "completion_tokens": 5}'],
      [{ prompt_tokens: 7.5, completion_tokens: null }],
    ])('OpenAI usage %j becomes non-negative integers marked estimated', async (u) => {
      usage = u;
      const result = await new OpenAIProvider({ apiKey: 'k', model: 'm', baseUrl }).generate(request());
      expect(Number.isSafeInteger(result.usage.inputTokens) && result.usage.inputTokens >= 0).toBe(true);
      expect(Number.isSafeInteger(result.usage.outputTokens) && result.usage.outputTokens >= 0).toBe(true);
      expect(result.usage.estimated).toBe(true);
    });

    it('Bedrock usage with negative values becomes a conservative estimate', async () => {
      const client = { send: async () => ({ output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 't', name: 'answer', input: { label: 'b', score: 1 } } }] } }, usage: { inputTokens: -1, outputTokens: 2.2 }, stopReason: 'tool_use', $metadata: {} }) as never };
      const result = await new BedrockProvider({ region: 'r', modelId: 'm', client }).generate(request());
      expect(result.usage.inputTokens).toBeGreaterThanOrEqual(0);
      expect(result.usage.outputTokens).toBe(3);
      expect(result.usage.estimated).toBe(true);
    });
  });
});

describe('E06 an already-aborted request reaches no provider and holds no budget', () => {
  it('through the retry and budget wrappers', async () => {
    let calls = 0;
    const inner = new MockProvider({ handlers });
    const counting: LlmProvider = { name: 'mock', model: 'm', generate: (r) => (calls++, inner.generate(r)) };
    const tracker = new BudgetTracker({ maxRequests: 1, maxInputTokens: 1e6, maxOutputTokens: 1e6 });
    const provider = withRetries(withBudget(counting, tracker), { sleep: () => Promise.resolve() });
    const controller = new AbortController();
    controller.abort();
    expect(await kindOf(provider.generate(request({ signal: controller.signal })))).toBe('aborted');
    expect(calls).toBe(0);
    expect(tracker.used.requests).toBe(0);
    // The single allowed request is still available.
    expect(await kindOf(provider.generate(request()))).toBe('resolved');
  });

  it('the OpenAI adapter does not send a request', async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error('should not be called')));
    const controller = new AbortController();
    controller.abort();
    const p = new OpenAIProvider({ apiKey: 'k', model: 'm', baseUrl: 'http://127.0.0.1:1', fetchImpl });
    expect(await kindOf(p.generate(request({ signal: controller.signal })))).toBe('aborted');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('the Bedrock adapter does not send a request', async () => {
    const send = vi.fn(() => Promise.reject(new Error('should not be called')));
    const controller = new AbortController();
    controller.abort();
    const p = new BedrockProvider({ region: 'r', modelId: 'm', client: { send } });
    expect(await kindOf(p.generate(request({ signal: controller.signal })))).toBe('aborted');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('E07 retry timers and abort listeners are cleaned up', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a long-lived signal carries no listeners after several retries', async () => {
    const controller = new AbortController();
    const provider = withRetries(new MockProvider({ handlers, faults: [{ fault: 'unavailable', times: 4 }] }), { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 2 });
    await provider.generate(request({ signal: controller.signal }));
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('aborting during a retry delay clears the timer and the listener', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const provider = withRetries(new MockProvider({ handlers, faults: [{ fault: 'unavailable' }] }), { maxAttempts: 3, baseDelayMs: 60_000, maxDelayMs: 60_000 });
    const pending = provider.generate(request({ signal: controller.signal })).then(() => 'resolved', (e: ProviderError) => e.kind);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    controller.abort();
    expect(await pending).toBe('aborted');
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('the mock timeout fault removes its listener once the timeout passes', async () => {
    const controller = new AbortController();
    const mock = new MockProvider({ handlers, faults: [{ fault: 'timeout', times: 1 }] });
    expect(await kindOf(mock.generate(request({ timeoutMs: 20, signal: controller.signal })))).toBe('timeout');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

describe('E08 duplicate keys in model output are rejected', () => {
  it.each([
    ['top level', '{"label":"a","label":"b","score":1}'],
    ['nested', '{"label":"a","score":1,"meta":{"k":1,"k":2}}'],
    ['inside an array', '{"label":"a","score":1,"items":[{"x":1},{"y":1,"y":2}]}'],
    ['escaped equivalent', '{"label":"a","\\u006cabel":"b","score":1}'],
    ['escaped in both', '{"\\u006cabel":"a","l\\u0061bel":"b","score":1}'],
  ])('%s', (_name, text) => {
    let error: ProviderError | null = null;
    try {
      parseStructured(text, Answer, 'test');
    } catch (e) {
      error = e as ProviderError;
    }
    expect(error?.kind).toBe('invalid_output');
    expect(error?.details.issues).toEqual(['duplicate key']);
  });

  it('the same key in different objects is fine', () => {
    expect(parseStructured('{"label":"a","score":1,"items":[{"label":1},{"label":2}]}', Answer, 'test')).toEqual({ label: 'a', score: 1 });
  });
});

describe('E09 code fences must be complete and match', () => {
  it.each([
    ['bare', '{"label":"a","score":1}'],
    ['json fence', '```json\n{"label":"a","score":1}\n```'],
    ['plain fence', '```\n{"label":"a","score":1}\n```'],
    ['fence with surrounding whitespace', '  \n```json\n{"label":"a","score":1}\n```\n '],
  ])('accepts %s', (_name, text) => {
    expect(parseStructured(text, Answer, 'test')).toEqual({ label: 'a', score: 1 });
  });

  it.each([
    ['opening only', '```json\n{"label":"a","score":1}'],
    ['closing only', '{"label":"a","score":1}\n```'],
    ['text before the fence', 'Here you go:\n```json\n{"label":"a","score":1}\n```'],
    ['text after the fence', '```json\n{"label":"a","score":1}\n```\nHope this helps'],
    ['two fenced blocks', '```json\n{"label":"a","score":1}\n```\n```json\n{"label":"b","score":2}\n```'],
    ['tilde fence', '~~~json\n{"label":"a","score":1}\n~~~'],
    ['other language', '```js\n{"label":"a","score":1}\n```'],
  ])('rejects %s', (_name, text) => {
    expect(() => parseStructured(text, Answer, 'test')).toThrow(ProviderError);
  });
});
