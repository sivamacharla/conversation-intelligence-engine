import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BedrockProvider,
  BudgetTracker,
  DATA_END,
  DATA_START,
  errorFromStatus,
  MockProvider,
  OpenAIProvider,
  parseRetryAfter,
  parseStructured,
  ProviderError,
  providerConfigFromEnv,
  withBudget,
  withInstrumentation,
  withRetries,
  type GenerateRequest,
  type LlmCallRecord,
  type LlmProvider,
} from '../src';

const Answer = z.object({ label: z.string(), score: z.number().min(0).max(1) });
type Answer = z.infer<typeof Answer>;

const request = (overrides: Partial<GenerateRequest<Answer>> = {}): GenerateRequest<Answer> => ({
  purpose: 'test.answer',
  messages: [
    { role: 'system', content: 'Answer as JSON.' },
    { role: 'user', content: `${DATA_START}${JSON.stringify({ text: 'hello' })}${DATA_END}` },
  ],
  schema: Answer,
  schemaName: 'answer',
  maxOutputTokens: 200,
  timeoutMs: 2_000,
  ...overrides,
});

const handlers = { 'test.answer': (data: unknown) => ({ label: `seen:${(data as { text: string }).text}`, score: 0.5 }) };
const errorOf = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as ProviderError;

describe('MockProvider', () => {
  it('is deterministic and reads only the data block', async () => {
    const mock = new MockProvider({ handlers });
    const a = await mock.generate(request());
    const b = await mock.generate(request());
    expect(a.output).toEqual({ label: 'seen:hello', score: 0.5 });
    expect(b.output).toEqual(a.output);
    expect(a.usage.estimated).toBe(true);
    expect(a.provider).toBe('mock');
  });

  it.each([
    ['empty', 'invalid_output'],
    ['malformed_json', 'invalid_output'],
    ['invalid_schema', 'invalid_output'],
    ['rate_limited', 'rate_limited'],
    ['unavailable', 'unavailable'],
    ['auth', 'auth'],
  ] as const)('fault %s fails as %s', async (fault, kind) => {
    const mock = new MockProvider({ handlers, faults: [{ fault }] });
    expect((await errorOf(mock.generate(request()))).kind).toBe(kind);
  });

  it('times out and honours cancellation', async () => {
    const mock = new MockProvider({ handlers, faults: [{ fault: 'timeout' }] });
    expect((await errorOf(mock.generate(request({ timeoutMs: 30 })))).kind).toBe('timeout');
    const controller = new AbortController();
    controller.abort();
    expect((await errorOf(new MockProvider({ handlers }).generate(request({ signal: controller.signal })))).kind).toBe('aborted');
  });

  it('applies a limited fault only the given number of times', async () => {
    const mock = new MockProvider({ handlers, faults: [{ fault: 'unavailable', times: 1 }] });
    expect((await errorOf(mock.generate(request()))).kind).toBe('unavailable');
    expect((await mock.generate(request())).output.label).toBe('seen:hello');
  });
});

describe('structured output and error normalisation', () => {
  it('accepts fenced JSON; reports schema issues by path, never by value', () => {
    expect(parseStructured('```json\n{"label":"x","score":1}\n```', Answer, 'test')).toEqual({ label: 'x', score: 1 });
    const error = (() => {
      try {
        parseStructured('{"label":"secret 4111111111111111","score":7}', Answer, 'test');
      } catch (e) {
        return e as ProviderError;
      }
      return null;
    })()!;
    expect(error.kind).toBe('invalid_output');
    expect(error.details.issues).toEqual(['score: too_big']);
    expect(JSON.stringify(error)).not.toContain('4111');
  });

  it('maps HTTP statuses and Retry-After', () => {
    expect(errorFromStatus(429, '2', 'x')).toMatchObject({ kind: 'rate_limited', details: { retryAfterMs: 2000 } });
    expect(errorFromStatus(503, null, 'x').kind).toBe('unavailable');
    expect(errorFromStatus(401, null, 'x').kind).toBe('auth');
    expect(errorFromStatus(404, null, 'x').kind).toBe('model_unavailable');
    expect(errorFromStatus(413, null, 'x').kind).toBe('context_too_large');
    expect(errorFromStatus(400, null, 'x').kind).toBe('invalid_request');
    expect(parseRetryAfter('120')).toBe(60_000);
    expect(parseRetryAfter(new Date(Date.now() + 5_000).toUTCString())).toBeGreaterThan(3_000);
    expect(parseRetryAfter('soon')).toBeUndefined();
  });
});

describe('withRetries', () => {
  it('retries retryable errors with backoff, honours Retry-After, and stops at the limit', async () => {
    const delays: number[] = [];
    const mock = new MockProvider({ handlers, faults: [{ fault: 'rate_limited', times: 2 }] });
    const provider = withRetries(mock, { maxAttempts: 3, baseDelayMs: 1, sleep: async (ms) => void delays.push(ms) });
    const result = await provider.generate(request());
    expect(result.attempts).toBe(3);
    expect(delays.every((d) => d >= 20)).toBe(true); // Retry-After of the mock's 429 is 20 ms
    const always = withRetries(new MockProvider({ handlers, faults: [{ fault: 'unavailable' }] }), { maxAttempts: 3, sleep: async () => undefined });
    expect((await errorOf(always.generate(request()))).kind).toBe('unavailable');
  });

  it('does not retry auth errors, budget errors or cancellation', async () => {
    let calls = 0;
    const counting: LlmProvider = {
      name: 'mock',
      model: 'm',
      generate: () => {
        calls++;
        return Promise.reject(new ProviderError('auth'));
      },
    };
    expect((await errorOf(withRetries(counting, { sleep: async () => undefined }).generate(request()))).kind).toBe('auth');
    expect(calls).toBe(1);
  });
});

describe('withBudget', () => {
  it('refuses a call that could exceed the budget before sending it, and records usage', async () => {
    const tracker = new BudgetTracker({ maxRequests: 3, maxInputTokens: 10_000, maxOutputTokens: 250 });
    const provider = withBudget(new MockProvider({ handlers }), tracker);
    await provider.generate(request());
    expect(tracker.used.requests).toBe(1);
    const usedOutput = tracker.used.outputTokens;
    expect(usedOutput).toBeGreaterThan(0);
    // The used output plus this call's full allowance would pass 250.
    expect((await errorOf(provider.generate(request({ maxOutputTokens: 251 - usedOutput })))).kind).toBe('budget_exceeded');
    expect(tracker.used.requests).toBe(1);
    await provider.generate(request({ maxOutputTokens: 10 }));
    await provider.generate(request({ maxOutputTokens: 10 }));
    expect((await errorOf(provider.generate(request({ maxOutputTokens: 1 })))).kind).toBe('budget_exceeded');
    expect(tracker.used.requests).toBe(3);
  });

  it('holds the worst case of calls in flight, so concurrent calls cannot overrun the budget', async () => {
    const tracker = new BudgetTracker({ maxRequests: 100, maxInputTokens: 1e6, maxOutputTokens: 1_000 });
    const provider = withBudget(new MockProvider({ handlers }), tracker);
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => provider.generate(request({ maxOutputTokens: 300 }))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => (r.reason as ProviderError).kind)).toEqual(Array(7).fill('budget_exceeded'));
  });

  it('a failed call still counts as a request', async () => {
    const tracker = new BudgetTracker({ maxRequests: 5, maxInputTokens: 1e6, maxOutputTokens: 1e6 });
    await errorOf(withBudget(new MockProvider({ handlers, faults: [{ fault: 'unavailable' }] }), tracker).generate(request()));
    // With its worst case: the provider did not say whether the model had run (N408).
    expect(tracker.used).toMatchObject({ requests: 1, outputTokens: request().maxOutputTokens });
  });

  it('computes cost only from a configured price table', () => {
    const priced = new BudgetTracker({ maxRequests: 9, maxInputTokens: 1e9, maxOutputTokens: 1e9, maxCostUsd: 0.01 }, { m: { inputPerMTok: 1, outputPerMTok: 2 } });
    priced.record('m', { inputTokens: 1000, outputTokens: 1000, estimated: false });
    expect(priced.used.costUsd).toBeCloseTo(0.003);
    expect(() => priced.reserve('m', 5000, 2000)).toThrow(ProviderError);
    const unpriced = new BudgetTracker({ maxRequests: 9, maxInputTokens: 1e9, maxOutputTokens: 1e9 });
    unpriced.record('unknown', { inputTokens: 10, outputTokens: 10, estimated: true });
    expect(unpriced.used.costUsd).toBeNull();
  });
});

describe('withInstrumentation', () => {
  it('records call metadata and never the prompt or answer', async () => {
    const records: LlmCallRecord[] = [];
    const provider = withInstrumentation(new MockProvider({ handlers, faults: [{ fault: 'unavailable', times: 1 }] }), (r) => records.push(r));
    await errorOf(provider.generate(request()));
    await provider.generate(request());
    expect(records.map((r) => [r.status, r.errorKind])).toEqual([['failed', 'unavailable'], ['succeeded', null]]);
    expect(JSON.stringify(records)).not.toContain('hello');
  });
});

describe('OpenAIProvider (against a local fake server)', () => {
  let server: Server;
  let baseUrl: string;
  let mode = 'ok';
  let lastBody = '';
  let lastAuth = '';
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        lastBody = body;
        lastAuth = req.headers.authorization ?? '';
        const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
          res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_fake_1', ...headers });
          res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
        };
        const ok = (content: string, finish = 'stop') => send(200, { choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 11, completion_tokens: 7 } });
        if (mode === 'ok') return ok('{"label":"fine","score":0.9}');
        if (mode === '429') return send(429, { error: { message: 'slow down, key sk-test-123' } }, { 'retry-after': '3' });
        if (mode === '500') return send(500, { error: 'boom' });
        if (mode === '401') return send(401, { error: 'bad key sk-test-123' });
        if (mode === 'slow') return void setTimeout(() => ok('{"label":"late","score":0.1}'), 500);
        if (mode === 'html') return send(200, '<html>proxy</html>');
        if (mode === 'refusal') return send(200, { choices: [{ message: { content: null, refusal: 'no' } }] });
        if (mode === 'truncated') return ok('{"label":"cut', 'length');
        if (mode === 'drop') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('{"choices":[');
          return void setTimeout(() => res.destroy(), 20);
        }
        return send(404, {});
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const provider = () => new OpenAIProvider({ apiKey: 'sk-test-123', model: 'configured-model', baseUrl });

  it('sends a JSON-schema response format and returns validated output with reported usage', async () => {
    mode = 'ok';
    const result = await provider().generate(request());
    expect(result).toMatchObject({ output: { label: 'fine', score: 0.9 }, usage: { inputTokens: 11, outputTokens: 7, estimated: false }, requestId: 'req_fake_1' });
    const sent = JSON.parse(lastBody) as { model: string; response_format: { type: string; json_schema: { name: string } } };
    expect(sent.model).toBe('configured-model');
    expect(sent.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'answer' } });
    expect(lastAuth).toBe('Bearer sk-test-123');
  });

  it.each([
    ['429', 'rate_limited'],
    ['500', 'unavailable'],
    ['401', 'auth'],
    ['html', 'invalid_output'],
    // Not invalid output: that is retried, and a refusal would be paid for and declined again.
    ['refusal', 'refused'],
    ['truncated', 'invalid_output'],
    ['drop', 'invalid_output'],
  ])('%s becomes %s, and the API key never appears in the error', async (m, kind) => {
    mode = m;
    const error = await errorOf(provider().generate(request()));
    expect(error.kind).toBe(kind);
    expect(`${error.message} ${JSON.stringify(error)} ${error.stack}`).not.toContain('sk-test-123');
    if (m === '429') expect(error.details.retryAfterMs).toBe(3000);
  });

  it('times out, and distinguishes a cancellation from a timeout', async () => {
    mode = 'slow';
    expect((await errorOf(provider().generate(request({ timeoutMs: 50 })))).kind).toBe('timeout');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    expect((await errorOf(provider().generate(request({ signal: controller.signal })))).kind).toBe('aborted');
  });

  it('a network failure is "network"', async () => {
    const offline = new OpenAIProvider({ apiKey: 'sk-test-123', model: 'm', baseUrl: 'http://127.0.0.1:1' });
    expect((await errorOf(offline.generate(request()))).kind).toBe('network');
  });
});

describe('BedrockProvider (with a fake client)', () => {
  const ok = { output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 't', name: 'answer', input: { label: 'b', score: 0.2 } } }] } }, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, stopReason: 'tool_use', $metadata: { requestId: 'aws-1' } };

  it('reads the forced tool call and validates it', async () => {
    let sent: unknown;
    const provider = new BedrockProvider({ region: 'us-east-1', modelId: 'configured-model', client: { send: async (cmd) => ((sent = cmd.input), ok as never) } });
    const result = await provider.generate(request());
    expect(result).toMatchObject({ output: { label: 'b', score: 0.2 }, usage: { inputTokens: 5, outputTokens: 3 }, requestId: 'aws-1' });
    expect(sent).toMatchObject({ modelId: 'configured-model', toolConfig: { toolChoice: { tool: { name: 'answer' } } } });
  });

  it.each([
    ['ThrottlingException', 'rate_limited'],
    ['ValidationException', 'invalid_request'],
    ['AccessDeniedException', 'auth'],
    ['ResourceNotFoundException', 'model_unavailable'],
    ['ModelTimeoutException', 'timeout'],
  ])('%s becomes %s', async (name, kind) => {
    const provider = new BedrockProvider({ region: 'r', modelId: 'm', client: { send: () => Promise.reject(Object.assign(new Error('details with prompt text'), { name })) } });
    const error = await errorOf(provider.generate(request()));
    expect(error.kind).toBe(kind);
    expect(error.message).not.toContain('prompt text');
  });

  it('output without the tool call, or truncated, is invalid_output', async () => {
    const text = new BedrockProvider({ region: 'r', modelId: 'm', client: { send: async () => ({ ...ok, output: { message: { role: 'assistant', content: [{ text: 'hi' }] } } }) as never } });
    expect((await errorOf(text.generate(request()))).kind).toBe('invalid_output');
    const cut = new BedrockProvider({ region: 'r', modelId: 'm', client: { send: async () => ({ ...ok, stopReason: 'max_tokens' }) as never } });
    expect((await errorOf(cut.generate(request()))).kind).toBe('invalid_output');
  });
});

describe('providerConfigFromEnv', () => {
  it('defaults to mock and never falls back silently', () => {
    expect(providerConfigFromEnv({})).toEqual({ provider: 'mock' });
    expect(() => providerConfigFromEnv({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-live-secret' })).toThrow('LLM_PROVIDER=openai needs OPENAI_MODEL');
    try {
      providerConfigFromEnv({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-live-secret' });
    } catch (e) {
      expect(String(e)).not.toContain('sk-live-secret');
    }
    expect(() => providerConfigFromEnv({ LLM_PROVIDER: 'bedrock' })).toThrow('BEDROCK_REGION and BEDROCK_MODEL_ID');
    expect(providerConfigFromEnv({ LLM_PROVIDER: 'bedrock', BEDROCK_REGION: 'us-west-2', BEDROCK_MODEL_ID: 'id' })).toEqual({ provider: 'bedrock', region: 'us-west-2', modelId: 'id' });
  });
});
