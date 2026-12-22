import { z } from 'zod';
import { BedrockProvider } from './bedrock';
import type { PriceTable } from './budget';
import { MockProvider, type MockFaultRule, type MockHandler } from './mock';
import { OpenAIProvider } from './openai';
import type { LlmProvider } from './types';

export type ProviderConfig =
  | { provider: 'mock' }
  | { provider: 'openai'; apiKey: string; model: string; baseUrl?: string }
  | { provider: 'bedrock'; region: string; modelId: string };

const Env = z.object({
  LLM_PROVIDER: z.enum(['mock', 'openai', 'bedrock']).default('mock'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().optional(),
  OPENAI_BASE_URL: z.url().optional(),
  BEDROCK_REGION: z.string().optional(),
  BEDROCK_MODEL_ID: z.string().optional(),
});

/**
 * Reads the provider choice. Mock is the default. A real provider is used only when asked for
 * explicitly and fully configured; a missing setting is an error naming the variable (never its
 * value). There is no silent fallback in either direction.
 */
export function providerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ProviderConfig {
  const e = Env.parse(env);
  if (e.LLM_PROVIDER === 'mock') return { provider: 'mock' };
  if (e.LLM_PROVIDER === 'openai') {
    const missing = (['OPENAI_API_KEY', 'OPENAI_MODEL'] as const).filter((k) => !e[k]);
    if (missing.length) throw new Error(`LLM_PROVIDER=openai needs ${missing.join(' and ')}`);
    return { provider: 'openai', apiKey: e.OPENAI_API_KEY!, model: e.OPENAI_MODEL!, ...(e.OPENAI_BASE_URL ? { baseUrl: e.OPENAI_BASE_URL } : {}) };
  }
  const missing = (['BEDROCK_REGION', 'BEDROCK_MODEL_ID'] as const).filter((k) => !e[k]);
  if (missing.length) throw new Error(`LLM_PROVIDER=bedrock needs ${missing.join(' and ')}`);
  return { provider: 'bedrock', region: e.BEDROCK_REGION!, modelId: e.BEDROCK_MODEL_ID! };
}

const Prices = z.record(z.string().min(1).max(128), z.object({ inputPerMTok: z.number().nonnegative().max(10_000), outputPerMTok: z.number().nonnegative().max(10_000) }).strict());

/**
 * Model prices (USD per million tokens) from LLM_PRICES, a JSON object such as
 * {"model-id": {"inputPerMTok": 1, "outputPerMTok": 4}}. None ship with the project: prices change,
 * so they are configured. Without a price for a model, cost is not tracked and cost limits are refused.
 */
export function pricesFromEnv(env: NodeJS.ProcessEnv = process.env): PriceTable {
  const raw = env.LLM_PRICES;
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
      return new OpenAIProvider(config);
    case 'bedrock':
      return new BedrockProvider(config);
  }
}
