import { readJson, ResponseTooLargeError } from '@cie/contracts';
import { z } from 'zod';
import { errorFromStatus, ProviderError } from './errors';
import { strictSchema } from './schema';
import { outputAllowance, settingsFor, type ModelSettings } from './settings';
import { abortKind, parseStructured, timeoutSignal } from './json';
import { assertFits, normalizeUsage, reservationTokens, type GenerateRequest, type GenerateResult, type LlmProvider } from './types';

/** Far more than the largest answer this project asks for (2,000 tokens). */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

export interface OpenAIConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  /** Defaults to what is known about the model family. */
  settings?: ModelSettings;
  fallback?: LlmProvider;
  fetchImpl?: typeof fetch;
}

interface ChatCompletion {
  choices?: Array<{ message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
}

/**
 * The error of a refused request. Its body is read only for the error code, and only codes named here
 * mean anything: the message can quote the prompt, so it goes nowhere.
 */
async function errorFrom(res: Response): Promise<ProviderError> {
  const plain = errorFromStatus(res.status, res.headers.get('retry-after'), 'openai');
  if (res.status !== 400 && res.status !== 429) {
    await res.body?.cancel().catch(() => undefined);
    return plain;
  }
  const body = (await readJson(res, MAX_ERROR_BYTES).catch(() => null)) as { error?: { code?: unknown } } | null;
  if (body?.error?.code === 'context_length_exceeded') return new ProviderError('context_too_large', plain.details);
  // A used-up quota also answers 429, but waiting does not bring it back.
  if (body?.error?.code === 'insufficient_quota') return new ProviderError('rate_limited', { ...plain.details, final: true, issues: ['the quota of the account is used up'] });
  return plain;
}

/**
 * OpenAI Chat Completions with a JSON-schema response format. Opt-in: only used when
 * LLM_PROVIDER=openai with OPENAI_API_KEY and OPENAI_MODEL set. Not verified against the live API
 * in this repository (no credentials are used); it is tested against a local fake server.
 */
export class OpenAIProvider implements LlmProvider {
  readonly name = 'openai' as const;
  readonly model: string;
  readonly settings: ModelSettings;
  readonly fallback?: LlmProvider;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: OpenAIConfig) {
    this.model = config.model;
    this.settings = config.settings ?? settingsFor('openai', config.model);
    this.fallback = config.fallback;
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com').replace(/\/+$/, '');
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
    if (request.signal?.aborted) throw new ProviderError('aborted', { provider: 'openai' });
    assertFits(this, request);
    const { settings } = this;
    const maxOutputTokens = outputAllowance(this, request);
    const strict = settings.structured === 'strict_schema' ? strictSchema(request.asks ?? request.schema, 'openai') : null;
    const started = performance.now();
    const signal = timeoutSignal(Math.max(request.timeoutMs, settings.minTimeoutMs), request.signal);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        signal,
        headers: { authorization: `Bearer ${this.config.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          messages: request.messages,
          max_completion_tokens: maxOutputTokens,
          ...(request.temperature === undefined || !settings.sendTemperature ? {} : { temperature: request.temperature }),
          ...(settings.effort === null ? {} : { reasoning_effort: settings.effort }),
          // The schema guides the model; the answer is still validated with Zod afterwards.
          response_format: { type: 'json_schema', json_schema: { name: request.schemaName, schema: strict?.json ?? z.toJSONSchema(request.asks ?? request.schema), strict: strict !== null } },
        }),
      });
    } catch {
      if (signal.aborted) throw new ProviderError(abortKind(request.signal), { provider: 'openai' });
      throw new ProviderError('network', { provider: 'openai' });
    }
    if (!res.ok) throw await errorFrom(res);
    let body: ChatCompletion;
    try {
      body = (await readJson(res, MAX_RESPONSE_BYTES)) as ChatCompletion;
    } catch (error) {
      if (signal.aborted) throw new ProviderError(abortKind(request.signal), { provider: 'openai' });
      throw new ProviderError('invalid_output', { provider: 'openai', issues: [error instanceof ResponseTooLargeError ? 'response is too large' : 'response body is not JSON'] });
    }
    const choice = body.choices?.[0];
    const text = choice?.message?.content ?? '';
    // Reported counts are used only when they are sane; otherwise a conservative estimate (E05).
    const usage = normalizeUsage(
      body.usage ? { inputTokens: body.usage.prompt_tokens, outputTokens: body.usage.completion_tokens, reasoningTokens: body.usage.completion_tokens_details?.reasoning_tokens, estimated: false } : null,
      { inputTokens: reservationTokens(request), outputTokens: maxOutputTokens },
    );
    // The request was processed: failures from here on carry its usage, so the budget charges it.
    // Asking the same again would be paid for again and declined again.
    if (choice?.message?.refusal || choice?.finish_reason === 'content_filter') throw new ProviderError('refused', { provider: 'openai', usage });
    if (choice?.finish_reason === 'length') throw new ProviderError('invalid_output', { provider: 'openai', issues: ['output truncated'], usage });
    let output: T;
    try {
      output = parseStructured(text, request.schema, 'openai', strict?.restore);
    } catch (error) {
      if (error instanceof ProviderError) throw new ProviderError(error.kind, { ...error.details, usage });
      throw error;
    }
    return {
      output,
      usage,
      provider: 'openai',
      model: this.model,
      latencyMs: Math.round(performance.now() - started),
      requestId: res.headers.get('x-request-id'),
      attempts: 1,
    };
  }
}
