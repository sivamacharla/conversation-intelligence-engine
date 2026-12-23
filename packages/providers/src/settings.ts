import { z } from 'zod';
import type { GenerateRequest, ProviderName } from './types';

/**
 * What differs between models of one provider. Everything else about a request is the same for all.
 *
 * Each setting has a default per model family (below) and can be set per model in
 * LLM_MODEL_SETTINGS. Nothing here is learned from an error at run time.
 */
export interface ModelSettings {
  /** Send the temperature a request asks for. Reasoning models refuse the parameter. */
  sendTemperature: boolean;
  /** How much the model may think; null sends nothing and leaves the provider's default. */
  effort: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  /**
   * Output tokens allowed on top of the answer's own limit, for models that think first. Providers
   * count and bill thinking as output, so it is part of the reservation and of the request's limit.
   */
  reasoningTokens: number;
  /**
   * The largest request (reserved input and all output) sent to the model. Set it to the context
   * window, or to the end of the price tier LLM_PRICES describes. Larger requests are never sent.
   */
  contextTokens: number | null;
  /**
   * How the output schema is asked for:
   * - schema: the provider's JSON-schema format as guidance (OpenAI, strict: false)
   * - strict_schema: constrained decoding, so the answer always has the right shape
   * - tool: one forced tool call (Bedrock models without structured outputs)
   * The answer is validated with Zod in every case.
   */
  structured: 'schema' | 'strict_schema' | 'tool';
  /** The least time a call may take. A first use of a strict schema can take 90 s on Bedrock. */
  minTimeoutMs: number;
}

const PLAIN: Record<ProviderName, ModelSettings> = {
  mock: { sendTemperature: true, effort: null, reasoningTokens: 0, contextTokens: null, structured: 'schema', minTimeoutMs: 0 },
  openai: { sendTemperature: true, effort: null, reasoningTokens: 0, contextTokens: null, structured: 'schema', minTimeoutMs: 0 },
  bedrock: { sendTemperature: true, effort: null, reasoningTokens: 0, contextTokens: null, structured: 'tool', minTimeoutMs: 0 },
};

/**
 * Families that refuse a plain request, from the providers' documentation on 2026-12-23:
 * - GPT-5 and GPT-6 reason first and take no temperature; prices double above 272,000 input tokens.
 * - Claude 5 thinks by default and takes no temperature; from Sonnet and Opus 5.5 on, a forced tool
 *   call is refused as well. Claude Haiku 5.5 costs five times as much above 100,000 input tokens.
 * - Claude Opus 4.7 and 4.8 take no temperature.
 */
const FAMILIES: ReadonlyArray<{ provider: ProviderName; model: RegExp; settings: Partial<ModelSettings> }> = [
  { provider: 'openai', model: /^gpt-[56](?:[.-]|$)/, settings: { sendTemperature: false, effort: 'low', reasoningTokens: 4_000, contextTokens: 272_000, structured: 'strict_schema' } },
  { provider: 'bedrock', model: /(?:^|\.)anthropic\.claude-haiku-5(?:-|$)/, settings: { sendTemperature: false, effort: 'low', reasoningTokens: 4_000, contextTokens: 100_000, structured: 'strict_schema', minTimeoutMs: 120_000 } },
  { provider: 'bedrock', model: /(?:^|\.)anthropic\.claude-[a-z]+-5(?:-|$)/, settings: { sendTemperature: false, effort: 'low', reasoningTokens: 4_000, contextTokens: 1_000_000, structured: 'strict_schema', minTimeoutMs: 120_000 } },
  { provider: 'bedrock', model: /(?:^|\.)anthropic\.claude-opus-4-[78](?:-|$)/, settings: { sendTemperature: false } },
];

const Overrides = z
  .strictObject({
    sendTemperature: z.boolean(),
    effort: z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max']).nullable(),
    reasoningTokens: z.number().int().min(0).max(64_000),
    contextTokens: z.number().int().min(1_000).max(10_000_000).nullable(),
    structured: z.enum(['schema', 'strict_schema', 'tool']),
    minTimeoutMs: z.number().int().min(0).max(300_000),
  })
  .partial();
export type ModelOverrides = Record<string, z.infer<typeof Overrides>>;

/** LLM_MODEL_SETTINGS: a JSON object of model id to settings. A typo is an error, not a default. */
export function modelOverridesFrom(raw: string | undefined): ModelOverrides {
  const out = Object.create(null) as ModelOverrides;
  if (!raw) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('LLM_MODEL_SETTINGS must be a JSON object of model id to settings');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('LLM_MODEL_SETTINGS must be a JSON object of model id to settings');
  for (const [model, value] of Object.entries(parsed)) {
    const r = Overrides.safeParse(value);
    if (!r.success) throw new Error(`LLM_MODEL_SETTINGS for ${JSON.stringify(model.slice(0, 128))} is not valid: ${r.error.issues.map((i) => i.path.join('.') || i.code).join(', ')}`);
    out[model] = r.data;
  }
  return out;
}

export function settingsFor(provider: ProviderName, model: string, overrides: ModelOverrides = {}): ModelSettings {
  const family = FAMILIES.find((f) => f.provider === provider && f.model.test(model))?.settings;
  const settings = { ...PLAIN[provider], ...family, ...(Object.hasOwn(overrides, model) ? overrides[model] : {}) };
  if (provider === 'openai' && settings.structured === 'tool') throw new Error(`model ${model}: structured "tool" is for Bedrock only`);
  if (provider === 'bedrock' && settings.structured === 'schema') throw new Error(`model ${model}: structured "schema" is for OpenAI only`);
  if (provider === 'bedrock' && settings.effort === 'none') throw new Error(`model ${model}: effort "none" is for OpenAI only`);
  return settings;
}

/** The most output tokens a call can be billed for: the answer's limit and the room for thinking. */
export const outputAllowance = (provider: { settings?: ModelSettings }, request: Pick<GenerateRequest<unknown>, 'maxOutputTokens'>): number => request.maxOutputTokens + (provider.settings?.reasoningTokens ?? 0);
