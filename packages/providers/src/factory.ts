import { setVariables } from '@cie/contracts';
import { z } from 'zod';
import { BedrockProvider } from './bedrock';
import type { PriceTable } from './budget';
import { MockProvider, type MockFaultRule, type MockHandler } from './mock';
import { OpenAIProvider } from './openai';
import { routeByPurpose } from './routing';
import { modelOverridesFrom, settingsFor, type ModelOverrides } from './settings';
import type { LlmProvider } from './types';

/** Settings both paid providers share. */
export interface ModelPolicy {
  /** Another model for some purposes. */
  routes?: Record<string, string>;
  /** Another model when one cannot be reached: model id to model id. */
  fallbacks?: Record<string, string>;
  modelSettings?: ModelOverrides;
}

export type ProviderConfig =
  | { provider: 'mock' }
  | ({ provider: 'openai'; apiKey: string; model: string; baseUrl?: string } & ModelPolicy)
  | ({ provider: 'bedrock'; region: string; modelId: string } & ModelPolicy);

const Env = z.object({
  LLM_PROVIDER: z.enum(['mock', 'openai', 'bedrock']).default('mock'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().optional(),
  OPENAI_BASE_URL: z.url().optional(),
  BEDROCK_REGION: z.string().optional(),
  BEDROCK_MODEL_ID: z.string().optional(),
  /** Another model of the same provider for some purposes, e.g. {"critic.review":"a-cheaper-model"}. */
  LLM_ROUTES: z.string().optional(),
  /** Another model of the same provider for outages, e.g. {"model-a":"model-b"}. Off unless set. */
  LLM_FALLBACKS: z.string().optional(),
  /** What differs per model, e.g. {"model-a":{"effort":"medium","contextTokens":200000}}. */
  LLM_MODEL_SETTINGS: z.string().optional(),
});

/**
 * Every call the system makes; a route for anything else is a typo and is refused at startup.
 * extraction.revise is the second look at claims the critic rejected: routed to a stronger model, only
 * the doubtful part of the work pays its price.
 */
export const PURPOSES = ['discovery.propose', 'extraction.extract', 'extraction.revise', 'critic.review', 'chat.plan', 'chat.answer', 'actions.plan'] as const;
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

const Fallbacks = z.record(z.string().min(1).max(128), z.string().min(1).max(128));

/** Everything about the models is checked at startup, so a typo cannot wait for an outage to show. */
function policyFrom(e: z.infer<typeof Env>, provider: 'openai' | 'bedrock', model: string): ModelPolicy {
  const { routes } = routesFrom(e.LLM_ROUTES);
  const used = new Set([model, ...Object.values(routes ?? {})]);
  let fallbacks: Record<string, string> | undefined;
  if (e.LLM_FALLBACKS) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(e.LLM_FALLBACKS);
    } catch {
      throw new Error('LLM_FALLBACKS must be a JSON object of model id to model id');
    }
    const r = Fallbacks.safeParse(parsed);
    if (!r.success) throw new Error('LLM_FALLBACKS must map model ids to model ids');
    for (const [from, to] of Object.entries(r.data)) {
      if (!used.has(from)) throw new Error(`LLM_FALLBACKS names ${JSON.stringify(from)}, which is not a configured model`);
      if (from === to) throw new Error(`LLM_FALLBACKS sends ${JSON.stringify(from)} to itself`);
    }
    fallbacks = r.data;
  }
  const modelSettings = modelOverridesFrom(e.LLM_MODEL_SETTINGS);
  const all = new Set([...used, ...Object.values(fallbacks ?? {})]);
  for (const m of Object.keys(modelSettings)) if (!all.has(m)) throw new Error(`LLM_MODEL_SETTINGS names ${JSON.stringify(m.slice(0, 128))}, which is not a configured model`);
  for (const m of all) settingsFor(provider, m, modelSettings);
  return { ...(routes ? { routes } : {}), ...(fallbacks ? { fallbacks } : {}), ...(Object.keys(modelSettings).length ? { modelSettings } : {}) };
}

/**
 * Reads the provider choice. Mock is the default. A real provider is used only when asked for
 * explicitly and fully configured; a missing setting is an error naming the variable (never its
 * value). Nothing ever falls back to another provider, and to another model only with LLM_FALLBACKS.
 */
export function providerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ProviderConfig {
  const e = Env.parse(setVariables(env));
  if (e.LLM_PROVIDER === 'mock') return { provider: 'mock' };
  if (e.LLM_PROVIDER === 'openai') {
    const missing = (['OPENAI_API_KEY', 'OPENAI_MODEL'] as const).filter((k) => !e[k]);
    if (missing.length) throw new Error(`LLM_PROVIDER=openai needs ${missing.join(' and ')}`);
    return { provider: 'openai', apiKey: e.OPENAI_API_KEY!, model: e.OPENAI_MODEL!, ...(e.OPENAI_BASE_URL ? { baseUrl: e.OPENAI_BASE_URL } : {}), ...policyFrom(e, 'openai', e.OPENAI_MODEL!) };
  }
  const missing = (['BEDROCK_REGION', 'BEDROCK_MODEL_ID'] as const).filter((k) => !e[k]);
  if (missing.length) throw new Error(`LLM_PROVIDER=bedrock needs ${missing.join(' and ')}`);
  return { provider: 'bedrock', region: e.BEDROCK_REGION!, modelId: e.BEDROCK_MODEL_ID!, ...policyFrom(e, 'bedrock', e.BEDROCK_MODEL_ID!) };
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
      return assemble(config, config.model, (model, fallback) => new OpenAIProvider({ apiKey: config.apiKey, model, baseUrl: config.baseUrl, settings: settingsFor('openai', model, config.modelSettings), fallback }));
    case 'bedrock':
      return assemble(config, config.modelId, (modelId, fallback) => new BedrockProvider({ region: config.region, modelId, settings: settingsFor('bedrock', modelId, config.modelSettings), fallback }));
  }
}

function assemble(policy: ModelPolicy, model: string, make: (model: string, fallback?: LlmProvider) => LlmProvider): LlmProvider {
  const second = (m: string) => (policy.fallbacks && Object.hasOwn(policy.fallbacks, m) ? make(policy.fallbacks[m]!) : undefined);
  const base = make(model, second(model));
  const routes = Object.entries(policy.routes ?? {});
  return routes.length ? routeByPurpose(base, Object.fromEntries(routes.map(([purpose, m]) => [purpose, make(m, second(m))]))) : base;
}
