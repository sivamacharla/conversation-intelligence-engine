/**
 * What differs between models: parameters they refuse, thinking that counts as output, schemas they
 * can be held to, context windows, refusals, quotas and outages. Everything runs against fakes. The
 * request shapes follow the providers' documentation of 2026-12-23; no live service was called.
 */
import type { ConverseCommand, ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { trace } from '@opentelemetry/api';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BedrockProvider,
  BudgetTracker,
  createProvider,
  FALLBACK_KINDS,
  guardProvider,
  modelOverridesFrom,
  OpenAIProvider,
  outputAllowance,
  ProviderError,
  providerConfigFromEnv,
  reservationTokens,
  settingsFor,
  strictSchema,
  withRetries,
  type GenerateRequest,
  type LlmCallRecord,
  type LlmProvider,
  type ProviderErrorKind,
  type RoutedProvider,
} from '../src';

const schema = z.object({ answer: z.string().min(1).max(5), n: z.array(z.number().min(0).max(1)).max(2) });
const good = { answer: 'yes', n: [0.5] };
const request = (extra: Partial<GenerateRequest<z.infer<typeof schema>>> = {}): GenerateRequest<z.infer<typeof schema>> => ({ purpose: 'extraction.extract', messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'hello' }], schema, schemaName: 'reply', maxOutputTokens: 100, temperature: 0, timeoutMs: 1_000, ...extra });
const errorOf = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e: unknown) => e as ProviderError);

type Body = Record<string, unknown> & { response_format: { json_schema: { schema: Record<string, unknown>; strict: boolean } } };
function openai(model: string, answer: (body: Body) => Response | Promise<Response> = () => Response.json({ choices: [{ message: { content: JSON.stringify(good) }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 20 } } })) {
  const bodies: Body[] = [];
  const provider = new OpenAIProvider({ apiKey: 'k', model, fetchImpl: async (_url, init) => { bodies.push(JSON.parse(init!.body as string) as Body); return answer(bodies.at(-1)!); } });
  return { provider, bodies };
}
const text = (value: unknown, extra: Partial<ConverseCommandOutput> = {}) => ({ $metadata: {}, stopReason: 'end_turn', output: { message: { role: 'assistant', content: [{ reasoningContent: { reasoningText: { text: 'private thoughts' } } }, { text: JSON.stringify(value) }] } }, usage: { inputTokens: 50, outputTokens: 60, totalTokens: 110 }, ...extra }) as ConverseCommandOutput;
function bedrock(modelId: string, answer: () => ConverseCommandOutput | Error = () => text(good)) {
  const sent: ConverseCommand['input'][] = [];
  const provider = new BedrockProvider({ region: 'us-east-1', modelId, client: { send: (c) => { sent.push(c.input); const a = answer(); return a instanceof Error ? Promise.reject(a) : Promise.resolve(a); } } });
  return { provider, sent };
}

describe('settings per model', () => {
  it.each([
    ['openai', 'gpt-6-luna', false, 'low', 'strict_schema', 272_000],
    ['openai', 'gpt-5.4-mini', false, 'low', 'strict_schema', 272_000],
    ['openai', 'gpt-4.1-mini', true, null, 'schema', null],
    ['openai', 'gpt-55', true, null, 'schema', null],
    ['bedrock', 'global.anthropic.claude-haiku-5-5', false, 'low', 'strict_schema', 100_000],
    ['bedrock', 'us.anthropic.claude-sonnet-5-6', false, 'low', 'strict_schema', 1_000_000],
    ['bedrock', 'anthropic.claude-opus-4-8', false, null, 'tool', null],
    ['bedrock', 'global.anthropic.claude-haiku-4-5-20251001-v1:0', true, null, 'tool', null],
    ['bedrock', 'amazon.nova-micro-v1:0', true, null, 'tool', null],
  ] as const)('%s %s', (provider, model, sendTemperature, effort, structured, contextTokens) => {
    expect(settingsFor(provider, model)).toMatchObject({ sendTemperature, effort, structured, contextTokens });
  });
  it('can be set, and a typo, an unknown model or an impossible combination stops the start', () => {
    const env = { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k', OPENAI_MODEL: 'gpt-6-luna' };
    const p = createProvider(providerConfigFromEnv({ ...env, LLM_MODEL_SETTINGS: '{"gpt-6-luna":{"effort":"medium","reasoningTokens":9000}}' }), { handlers: {} });
    expect(p.settings).toMatchObject({ effort: 'medium', reasoningTokens: 9_000, sendTemperature: false });
    for (const bad of ['nope', '[]', '{"gpt-6-luna":{"efort":"low"}}', '{"gpt-6-luna":{"effort":"huge"}}', '{"gpt-6-luna":{"contextTokens":-1}}', '{"gpt-7":{"effort":"low"}}', '{"gpt-6-luna":{"structured":"tool"}}', '{"__proto__":{"effort":"low"}}']) {
      expect(() => providerConfigFromEnv({ ...env, LLM_MODEL_SETTINGS: bad }), bad).toThrow(/LLM_MODEL_SETTINGS|structured/);
    }
    expect(() => providerConfigFromEnv({ LLM_PROVIDER: 'bedrock', BEDROCK_REGION: 'us-east-1', BEDROCK_MODEL_ID: 'm', LLM_MODEL_SETTINGS: '{"m":{"effort":"none"}}' })).toThrow(/effort/);
    expect(modelOverridesFrom(undefined)).toEqual({});
  });
});

describe('what is sent', () => {
  it('OpenAI reasoning models: no temperature, an effort, room to think, and a strict schema', async () => {
    const { provider, bodies } = openai('gpt-6-luna');
    const r = await provider.generate(request());
    expect(r).toMatchObject({ output: good, usage: { inputTokens: 40, outputTokens: 30, reasoningTokens: 20, estimated: false } });
    expect(bodies[0]).toMatchObject({ model: 'gpt-6-luna', max_completion_tokens: 4_100, reasoning_effort: 'low', response_format: { json_schema: { strict: true } } });
    expect(bodies[0]).not.toHaveProperty('temperature');
  });
  it('other OpenAI models: exactly what was sent before', async () => {
    const { provider, bodies } = openai('gpt-4.1-mini');
    await provider.generate(request());
    expect(bodies[0]).toMatchObject({ temperature: 0, max_completion_tokens: 100, response_format: { json_schema: { strict: false, schema: z.toJSONSchema(schema) } } });
    expect(bodies[0]).not.toHaveProperty('reasoning_effort');
  });
  it('Claude 5 on Bedrock: a structured output and an effort, no temperature and no forced tool; its thoughts are dropped', async () => {
    const { provider, sent } = bedrock('global.anthropic.claude-haiku-5-5');
    const r = await provider.generate(request());
    expect(r.output).toEqual(good);
    expect(JSON.stringify(r)).not.toContain('private');
    expect(sent[0]!.inferenceConfig).toEqual({ maxTokens: 4_100 });
    expect(sent[0]!.toolConfig).toBeUndefined();
    expect(sent[0]!.outputConfig).toMatchObject({ effort: 'low', textFormat: { type: 'json_schema', structure: { jsonSchema: { name: 'reply' } } } });
    expect(JSON.parse(sent[0]!.outputConfig!.textFormat!.structure!.jsonSchema!.schema!)).toEqual(strictSchema(schema, 'bedrock')!.json);
  });
  it('older Bedrock models: the forced tool and the temperature, as before', async () => {
    const { provider, sent } = bedrock('amazon.nova-micro-v1:0', () => ({ ...text(good), output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 't', name: 'reply', input: good } }] } } }));
    await provider.generate(request());
    expect(sent[0]).toMatchObject({ inferenceConfig: { maxTokens: 100, temperature: 0 }, toolConfig: { toolChoice: { tool: { name: 'reply' } } } });
    expect(sent[0]!.outputConfig).toBeUndefined();
  });
  it('a constrained answer is still checked: a limit the provider cannot enforce is enforced here', async () => {
    const { provider } = bedrock('global.anthropic.claude-haiku-5-5', () => text({ answer: 'far too long', n: [] }));
    expect(await errorOf(provider.generate(request()))).toMatchObject({ kind: 'invalid_output', details: { issues: ['answer: too_big'], usage: { outputTokens: 60 } } });
  });
});

describe('strict schemas', () => {
  it('drop what Bedrock refuses and say it in words; OpenAI keeps it', () => {
    expect(strictSchema(schema, 'bedrock')!.json).toEqual({
      type: 'object',
      properties: { answer: { type: 'string', description: '1 to 5 characters' }, n: { type: 'array', items: { type: 'number', description: '0 to 1' }, description: 'at most 2 items' } },
      required: ['answer', 'n'],
      additionalProperties: false,
    });
    expect(strictSchema(schema, 'openai')!.json).toMatchObject({ properties: { answer: { minLength: 1, maxLength: 5 }, n: { maxItems: 2 } } });
  });
  it('a property that may be left out is asked for as null, and is left out again', async () => {
    const loose = z.object({ call: z.object({ days: z.number().optional(), tool: z.string() }) });
    expect(strictSchema(loose, 'openai')!.json).toMatchObject({ properties: { call: { required: ['days', 'tool'], properties: { days: { anyOf: [{ type: 'number' }, { type: 'null' }] } } } } });
    const answer = { call: { days: null, tool: 't' } };
    const o = openai('gpt-6-luna', () => Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
    expect((await o.provider.generate({ ...request(), schema: loose })).output).toStrictEqual({ call: { tool: 't' } });
    const b = bedrock('global.anthropic.claude-haiku-5-5', () => text(answer));
    expect((await b.provider.generate({ ...request(), schema: loose })).output).toStrictEqual({ call: { tool: 't' } });
    // A null that means something is never dropped: then the schema counts as not expressible.
    expect(strictSchema(z.object({ a: z.string().nullable() }), 'openai')!.restore({ a: null })).toEqual({ a: null });
    expect(strictSchema(z.object({ a: z.string().nullable(), b: z.string().optional() }), 'openai')).toBeNull();
  });
  it('what is asked for can be narrower than what is accepted', async () => {
    const accepts = z.object({ args: z.record(z.string(), z.unknown()) });
    const asks = z.object({ args: z.object({ days: z.number() }) });
    const o = openai('gpt-6-luna', () => Response.json({ choices: [{ message: { content: '{"args":{"other":1}}' } }] }));
    expect((await o.provider.generate({ ...request(), schema: accepts, asks })).output).toEqual({ args: { other: 1 } });
    expect(o.bodies[0]!.response_format.json_schema).toMatchObject({ strict: true, schema: { properties: { args: { required: ['days'] } } } });
  });
  it('a schema that cannot be constrained is not sent as if it were', async () => {
    const open = z.object({ a: z.string().optional(), b: z.record(z.string(), z.string()) });
    expect(strictSchema(open, 'openai')).toBeNull();
    const { provider, bodies } = openai('gpt-6-luna', () => Response.json({ choices: [{ message: { content: '{"b":{}}' } }] }));
    await provider.generate({ ...request(), schema: open });
    expect(bodies[0]!.response_format.json_schema.strict).toBe(false);
    const b = bedrock('global.anthropic.claude-haiku-5-5');
    expect(await errorOf(b.provider.generate({ ...request(), schema: open }))).toMatchObject({ kind: 'invalid_request' });
    expect(b.sent).toHaveLength(0);
  });
});

describe('tokens', () => {
  it('thinking is part of what is held and of the worst case', async () => {
    const { provider } = openai('gpt-6-luna', () => new Response('', { status: 500 }));
    expect(outputAllowance(provider, request())).toBe(4_100);
    const tight = new BudgetTracker({ maxRequests: 9, maxInputTokens: 1e6, maxOutputTokens: 4_099 });
    expect(await errorOf(guardProvider(provider, { gate: tight, onCall: () => undefined }).generate(request()))).toMatchObject({ kind: 'budget_exceeded' });
    const enough = new BudgetTracker({ maxRequests: 9, maxInputTokens: 1e6, maxOutputTokens: 4_100 });
    await errorOf(guardProvider(provider, { gate: enough, onCall: () => undefined, retries: { maxAttempts: 1 } }).generate(request()));
    expect(enough.used.outputTokens).toBe(4_100);
  });
  it('a request that does not fit the model is not sent and costs nothing', async () => {
    for (const { provider, seen } of [openaiSeen(), bedrockSeen()]) {
      const budget = new BudgetTracker({ maxRequests: 9, maxInputTokens: 1e9, maxOutputTokens: 1e9 });
      const calls: LlmCallRecord[] = [];
      const e = await errorOf(guardProvider(provider, { gate: budget, onCall: (c) => calls.push(c) }).generate(request({ messages: [{ role: 'user', content: 'word '.repeat(200_000) }] })));
      expect(e.kind).toBe('context_too_large');
      expect(seen).toHaveLength(0);
      expect(budget.used).toMatchObject({ requests: 1, inputTokens: 0, outputTokens: 0 });
      expect(calls).toMatchObject([{ status: 'failed', errorKind: 'context_too_large' }]);
    }
  });
  it('input read from or written to a cache is on the bill, so it counts', async () => {
    const { provider } = bedrock('global.anthropic.claude-haiku-5-5', () => text(good, { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 115, cacheReadInputTokens: 70, cacheWriteInputTokens: 30 } }));
    expect((await provider.generate(request())).usage).toMatchObject({ inputTokens: 110, outputTokens: 5, estimated: false });
  });
  it('a model with a slow first answer gets the time it needs, and can still be cancelled', async () => {
    const seen: number[] = [];
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { seen.push(ms); return new AbortController().signal; });
    await bedrock('global.anthropic.claude-haiku-5-5').provider.generate(request());
    await openai('gpt-4.1-mini').provider.generate(request());
    timeout.mockRestore();
    expect(seen).toEqual([120_000, 1_000]);
  });
});
const openaiSeen = () => { const o = openai('gpt-6-luna'); return { provider: o.provider as LlmProvider, seen: o.bodies as unknown[] }; };
const bedrockSeen = () => { const b = bedrock('global.anthropic.claude-haiku-5-5'); return { provider: b.provider as LlmProvider, seen: b.sent as unknown[] }; };

describe('failures that only look alike', () => {
  const retried = async (p: LlmProvider, n: () => number) => { const e = await errorOf(withRetries(p, { maxAttempts: 3, sleep: async () => undefined }).generate(request())); return [e.kind, n()]; };
  it('OpenAI: a used-up quota is not a rate limit that passes, a refusal and an oversized prompt are not retried', async () => {
    const error = (status: number, code: string) => () => Response.json({ error: { code, message: 'quotes the prompt: hello' } }, { status });
    for (const [answer, kind, sent] of [
      [error(429, 'insufficient_quota'), 'rate_limited', 1],
      [error(429, 'rate_limit_exceeded'), 'rate_limited', 3],
      [error(400, 'context_length_exceeded'), 'context_too_large', 1],
      [error(400, 'invalid_value'), 'invalid_request', 1],
      [() => new Response('<html>', { status: 400 }), 'invalid_request', 1],
      [() => Response.json({ choices: [{ message: { refusal: 'I cannot help with hello' } }], usage: { prompt_tokens: 5, completion_tokens: 6 } }), 'refused', 1],
      [() => Response.json({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }), 'refused', 1],
    ] as Array<[() => Response, string, number]>) {
      const o = openai('gpt-6-luna', answer);
      expect(await retried(o.provider, () => o.bodies.length)).toEqual([kind, sent]);
      const e = await errorOf(o.provider.generate(request()));
      expect(JSON.stringify([e.message, e.details])).not.toContain('hello');
    }
  });
  it('Bedrock: the same distinctions, by stop reason and error', async () => {
    const thrown = (name: string, message = 'm') => () => Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });
    for (const [answer, kind, sent] of [
      [() => text(good, { stopReason: 'content_filtered' }), 'refused', 1],
      [() => text(good, { stopReason: 'refusal' as never }), 'refused', 1],
      [() => text(good, { stopReason: 'guardrail_intervened' }), 'refused', 1],
      [() => text(good, { stopReason: 'model_context_window_exceeded' }), 'context_too_large', 1],
      [() => text(good, { stopReason: 'malformed_model_output' }), 'invalid_output', 3],
      [() => text(good, { stopReason: 'max_tokens' }), 'invalid_output', 3],
      [thrown('ValidationException', 'output_config.format: the response could not be completed to match the schema'), 'invalid_output', 3],
      [thrown('ValidationException', 'Input is too long for requested model.'), 'context_too_large', 1],
      [thrown('ValidationException', 'temperature is not supported: hello'), 'invalid_request', 1],
      [thrown('ModelErrorException'), 'unavailable', 3],
    ] as Array<[() => ConverseCommandOutput | Error, string, number]>) {
      const b = bedrock('global.anthropic.claude-haiku-5-5', answer);
      expect(await retried(b.provider, () => b.sent.length), kind).toEqual([kind, sent]);
      const e = await errorOf(b.provider.generate(request()));
      expect(JSON.stringify([e.message, e.details])).not.toContain('hello');
    }
  });
  it('a Retry-After is waited out in full, or not at all', async () => {
    const waits: number[] = [];
    const limited = (retryAfterMs: number): LlmProvider => ({ name: 'mock', model: 'm', generate: () => Promise.reject(new ProviderError('rate_limited', { retryAfterMs })) });
    const run = (ms: number, maxRetryAfterMs?: number) => errorOf(withRetries(limited(ms), { maxAttempts: 2, maxDelayMs: 1_000, maxRetryAfterMs, sleep: async (d) => void waits.push(d) }).generate(request()));
    await run(30_000);
    expect(waits).toEqual([]);
    await run(30_000, 60_000);
    expect(waits).toEqual([30_000]);
  });
});

describe('fallback to a second model', () => {
  const fails = (kind: ProviderErrorKind | null, model: string, log: string[], fallback?: LlmProvider): LlmProvider => ({
    name: 'openai', model, fallback,
    generate: <T>() => { log.push(model); return kind ? Promise.reject(new ProviderError(kind)) : Promise.resolve({ output: good as T, usage: { inputTokens: 10, outputTokens: 10, estimated: false }, provider: 'openai' as const, model, latencyMs: 1, requestId: null, attempts: 1 }); },
  });
  const prices = { big: { inputPerMTok: 1, outputPerMTok: 1 }, small: { inputPerMTok: 100, outputPerMTok: 100 } };
  const setup = (kind: ProviderErrorKind, maxCostUsd = 1) => {
    const log: string[] = [];
    const calls: LlmCallRecord[] = [];
    const events: unknown[] = [];
    const budget = new BudgetTracker({ maxRequests: 9, maxInputTokens: 1e6, maxOutputTokens: 1e6, maxCostUsd }, prices);
    const p = guardProvider(fails(kind, 'big', log, fails(null, 'small', log)), { gate: budget, onCall: (c) => calls.push(c), retries: { maxAttempts: 2, sleep: async () => undefined }, onFallback: (e) => events.push(e) });
    return { p, log, calls, events, budget };
  };
  it.each([...FALLBACK_KINDS])('%s: after the retries, under its own name and price', async (kind) => {
    const s = setup(kind);
    const r = await s.p.generate(request());
    expect(r.model).toBe('small');
    expect(s.log.at(-1)).toBe('small');
    expect(s.log.filter((m) => m === 'big')).toHaveLength(kind === 'model_unavailable' ? 1 : 2);
    expect(s.calls.at(-1)).toMatchObject({ model: 'small', status: 'succeeded' });
    expect(s.budget.used.costUsd).toBeGreaterThanOrEqual((20 * 100) / 1e6);
    expect(s.events).toEqual([{ purpose: 'extraction.extract', from: 'big', to: 'small', kind }]);
  });
  it.each(['refused', 'invalid_output', 'invalid_request', 'context_too_large', 'auth', 'aborted', 'budget_exceeded'] as const)('%s is never answered by another model', async (kind) => {
    const s = setup(kind);
    expect((await errorOf(s.p.generate(request()))).kind).toBe(kind);
    expect(s.log).not.toContain('small');
    expect(s.events).toEqual([]);
  });
  it('is held to the same spending limit at its own price', async () => {
    // Enough for the first model's worst case, not for the second's.
    const worst = (price: number) => ((reservationTokens(request()) + 100) * price) / 1e6;
    const s = setup('rate_limited', worst(1) * 2);
    expect((await errorOf(s.p.generate(request()))).kind).toBe('budget_exceeded');
    expect(s.log).toEqual(['big', 'big']);
  });
  it('is off unless configured, one step deep, and only for models in use', () => {
    const env = { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k', OPENAI_MODEL: 'a', LLM_ROUTES: '{"critic.review":"b"}' };
    expect(createProvider(providerConfigFromEnv(env), { handlers: {} }).fallback).toBeUndefined();
    const p = createProvider(providerConfigFromEnv({ ...env, LLM_FALLBACKS: '{"a":"b","b":"c"}' }), { handlers: {} }) as RoutedProvider;
    expect(p.fallback?.model).toBe('b');
    expect(p.fallback?.fallback).toBeUndefined();
    expect(p.routes.get('critic.review')?.fallback?.model).toBe('c');
    for (const bad of ['x', '{"a":"a"}', '{"z":"a"}', '{"a":1}', '{"constructor":"a"}']) expect(() => providerConfigFromEnv({ ...env, LLM_FALLBACKS: bad }), bad).toThrow(/LLM_FALLBACKS/);
  });
});

it('spans use the standard names and carry no text', async () => {
  const attributes: Record<string, unknown> = {};
  const span = { setAttributes: (a: object) => Object.assign(attributes, a), setStatus: () => undefined, end: () => undefined };
  const tracer = trace.getTracer('cie.providers');
  const start = vi.spyOn(Object.getPrototypeOf(tracer) as { startActiveSpan(name: string, fn: (s: unknown) => unknown): unknown }, 'startActiveSpan').mockImplementation((_n, fn) => fn(span));
  await guardProvider(openai('gpt-6-luna').provider, { gate: new BudgetTracker({ maxRequests: 9, maxInputTokens: 1e6, maxOutputTokens: 1e6 }), onCall: () => undefined }).generate(request());
  start.mockRestore();
  expect(attributes).toMatchObject({ 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai', 'gen_ai.request.model': 'gpt-6-luna', 'gen_ai.request.max_tokens': 4_100, 'gen_ai.usage.input_tokens': 40, 'gen_ai.usage.output_tokens': 30, 'gen_ai.usage.reasoning.output_tokens': 20 });
  expect(JSON.stringify(attributes)).not.toMatch(/hello|rules|yes/);
});
