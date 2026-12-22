import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createProvider, mapModels, providerConfigFromEnv, ProviderError, routeByPurpose, withBudget, type BudgetGate, type GenerateRequest, type LlmProvider, type RoutedProvider } from '../src';

const model = (name: string, calls: string[], fail = false, provider: 'openai' | 'bedrock' = 'openai'): LlmProvider => ({
  name: provider,
  model: name,
  generate: <T>(r: GenerateRequest<T>) => {
    calls.push(`${name}:${r.purpose}`);
    return fail ? Promise.reject(new ProviderError('rate_limited')) : Promise.resolve({ output: {} as T, usage: { inputTokens: 1, outputTokens: 1, estimated: false }, provider, model: name, latencyMs: 1, requestId: null, attempts: 1 });
  },
});
const request = (purpose: string): GenerateRequest<unknown> => ({ purpose, messages: [{ role: 'user', content: 'x' }], schema: z.unknown(), schemaName: 's', maxOutputTokens: 1, timeoutMs: 100 });

describe('model routing', () => {
  it('holds, prices and calls each purpose under its own model', async () => {
    const calls: string[] = [];
    const held: string[] = [];
    const gate: BudgetGate = { hold: (m) => (held.push(m), Promise.resolve({ settle: () => Promise.resolve(), release: () => Promise.resolve() })) };
    const p = mapModels(routeByPurpose(model('big', calls), { 'critic.review': model('small', calls) }), (x) => withBudget(x, gate));
    await p.generate(request('extraction.extract'));
    await p.generate(request('critic.review'));
    expect(calls).toEqual(['big:extraction.extract', 'small:critic.review']);
    expect(held).toEqual(['big', 'small']);
  });
  it('never sends a failed call to another model', async () => {
    const calls: string[] = [];
    const p = routeByPurpose(model('big', calls), { 'critic.review': model('small', calls, true) });
    await expect(p.generate(request('critic.review'))).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(calls).toEqual(['small:critic.review']);
  });
  it('refuses a route to another provider', () => {
    expect(() => routeByPurpose(model('big', []), { 'critic.review': model('other', [], false, 'bedrock') })).toThrow(/only openai is configured/);
  });
  it('reads routes from the environment, and refuses unknown purposes at startup', () => {
    const env = { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k', OPENAI_MODEL: 'big' };
    const p = createProvider(providerConfigFromEnv({ ...env, LLM_ROUTES: '{"critic.review":"small"}' }), { handlers: {} }) as RoutedProvider;
    expect(p.model).toBe('big');
    expect(p.routes.get('critic.review')?.model).toBe('small');
    for (const bad of ['{"critic":"small"}', '{"critic.review":1}', 'not json', '{"__proto__":"small"}']) expect(() => providerConfigFromEnv({ ...env, LLM_ROUTES: bad })).toThrow(/LLM_ROUTES/);
    // The mock has no models to route to, and an unused setting never switches it to a paid one.
    expect(createProvider(providerConfigFromEnv({ LLM_ROUTES: '{"critic.review":"small"}' }), { handlers: {} }).name).toBe('mock');
  });
});
