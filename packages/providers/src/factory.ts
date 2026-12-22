import { setVariables } from '@cie/contracts';
import { z } from 'zod';
import { BedrockProvider } from './bedrock';
import type { PriceTable } from './budget';
import { MockProvider, type MockFaultRule, type MockHandler } from './mock';
import { OpenAIProvider } from './openai';
import { routeByPurpose } from './routing';
import type { LlmProvider } from './types';

export type ProviderConfig =
  | { provider: 'mock' }
  | { provider: 'openai'; apiKey: string; model: string; baseUrl?: string; routes?: Record<string, string> }
  | { provider: 'bedrock'; region: string; modelId: string; routes?: Record<string, string> };

const Env = z.object({
  LLM_PROVIDER: z.enum(['mock', 'openai', 'bedrock']).default('mock'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().optional(),
  OPENAI_BASE_URL: z.url().optional(),
  BEDROCK_REGION: z.string().optional(),
  BEDROCK_MODEL_ID: z.string().optional(),
  /** Another model of the same provider for some purposes, e.g. {"critic.review":"a-cheaper-model"}. */
  LLM_ROUTES: z.string().optional(),
});

/** Every call the system makes; a route for anything else is a typo and is refused at startup. */
export const PURPOSES = ['discovery.propose', 'extraction.extract', 'critic.review', 'chat.plan', 'chat.answer', 'actions.plan'] as const;
const Routes = z.partialRecord(z.enum(PURPOSES), z.string().min(1).max(128));

function routesFrom(raw: string | undefined): { routes?: Record<string, string> } {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('LLM_ROUTES must be a JSON object of purpose to model id');
  }
  const r = Routes.safeParse(parsed);
  // Own keys are checked as well: the schema skips "__proto__" instead of reporting it.
  if (!r.success || Object.keys(parsed as object).some((k) => !(PURPOSES as readonly string[]).includes(k))) throw new Error(`LLM_ROUTES must map known purposes (${PURPOSES.join(', ')}) to model ids`);
  return { routes: r.data };
}

/**
 * Reads the provider choice. Mock is the default. A real provider is used only when asked for
 * explicitly and fully configured; a missing setting is an error naming the variable (never its
 * value). There is no silent fallback in either direction.
 */
export function providerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ProviderConfig {
  const e = Env.parse(setVariables(env));
  if (e.LLM_PROVIDER === 'mock') return { provider: 'mock' };
  if (e.LLM_PROVIDER === 'openai') {
    const missing = (['OPENAI_API_KEY', 'OPENAI_MODEL'] as const).filter((k) => !e[k]);
    if (missing.length) throw new Error(`LLM_PROVIDER=openai needs ${missing.join(' and ')}`);
    return { provider: 'openai', apiKey: e.OPENAI_API_KEY!, model: e.OPENAI_MODEL!, ...(e.OPENAI_BASE_URL ? { baseUrl: e.OPENAI_BASE_URL } : {}), ...routesFrom(e.LLM_ROUTES) };
  }
  const missing = (['BEDROCK_REGION', 'BEDROCK_MODEL_ID'] as const).filter((k) => !e[k]);
  if (missing.length) throw new Error(`LLM_PROVIDER=bedrock needs ${missing.join(' and ')}`);
  return { provider: 'bedrock', region: e.BEDROCK_REGION!, modelId: e.BEDROCK_MODEL_ID!, ...routesFrom(e.LLM_ROUTES) };
}

const Prices = z.record(z.string().min(1).max(128), z.object({ inputPerMTok: z.number().nonnegative().max(10_000), outputPerMTok: z.number().nonnegative().max(10_000) }).strict());

/**
 * Model prices (USD per million tokens) from LLM_PRICES, a JSON object such as
 * {"model-id": {"inputPerMTok": 1, "outputPerMTok": 4}}. None ship with the project: prices change,
 * so they are configured. Without a price for a model, cost is not tracked and cost limits are refused.
 */
export function pricesFromEnv(env: NodeJS.ProcessEnv = process.env): PriceTable {
  const raw = setVariables(env).LLM_PRICES;
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('LLM_PRICES must be a JSON object of model prices');
  }
  const result = Prices.safeParse(parsed);
  if (!result.success) throw new Error('LLM_PRICES must map model ids to { inputPerMTok, outputPerMTok }');
  // Copied into a null-prototype object so a model id such as "__proto__" stays an ordinary key.
  const prices = Object.create(null) as PriceTable;
  for (const [model, price] of Object.entries(result.data)) prices[model] = price;
  return prices;
}

/** Provider and model a configuration will use, for recording on runs (no secrets). */
export function describeProvider(config: ProviderConfig): { provider: ProviderConfig['provider']; model: string } {
  if (config.provider === 'mock') return { provider: 'mock', model: 'mock-rules-v1' };
  if (config.provider === 'openai') return { provider: 'openai', model: config.model };
  return { provider: 'bedrock', model: config.modelId };
}

export function createProvider(config: ProviderConfig, mock: { handlers: Record<string, MockHandler>; faults?: MockFaultRule[] }): LlmProvider {
  switch (config.provider) {
    case 'mock':
      return new MockProvider(mock);
    case 'openai':
      return routed(new OpenAIProvider(config), config.routes, (model) => new OpenAIProvider({ ...config, model }));
    case 'bedrock':
      return routed(new BedrockProvider(config), config.routes, (modelId) => new BedrockProvider({ ...config, modelId }));
  }
}

const routed = (base: LlmProvider, routes: Record<string, string> | undefined, make: (model: string) => LlmProvider): LlmProvider => (routes && Object.keys(routes).length ? routeByPurpose(base, Object.fromEntries(Object.entries(routes).map(([purpose, model]) => [purpose, make(model)]))) : base);
