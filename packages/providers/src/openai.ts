import { readJson, ResponseTooLargeError } from '@cie/contracts';
import { z } from 'zod';
import { errorFromStatus, ProviderError } from './errors';
import { abortKind, parseStructured, timeoutSignal } from './json';
import { normalizeUsage, reservationTokens, type GenerateRequest, type GenerateResult, type LlmProvider } from './types';

/** Far more than the largest answer this project asks for (2,000 tokens). */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface OpenAIConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

interface ChatCompletion {
  choices?: Array<{ message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/**
 * OpenAI Chat Completions with a JSON-schema response format. Opt-in: only used when
 * LLM_PROVIDER=openai with OPENAI_API_KEY and OPENAI_MODEL set. Not verified against the live API
 * in this repository (no credentials are used); it is tested against a local fake server.
 */
export class OpenAIProvider implements LlmProvider {
  readonly name = 'openai' as const;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: OpenAIConfig) {
    this.model = config.model;
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com').replace(/\/+$/, '');
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
    if (request.signal?.aborted) throw new ProviderError('aborted', { provider: 'openai' });
    const started = performance.now();
    const signal = timeoutSignal(request.timeoutMs, request.signal);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        signal,
        headers: { authorization: `Bearer ${this.config.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          messages: request.messages,
          max_completion_tokens: request.maxOutputTokens,
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          // The schema guides the model; the answer is still validated with Zod afterwards.
          response_format: { type: 'json_schema', json_schema: { name: request.schemaName, schema: z.toJSONSchema(request.schema), strict: false } },
        }),
      });
    } catch {
      if (signal.aborted) throw new ProviderError(abortKind(request.signal), { provider: 'openai' });
      throw new ProviderError('network', { provider: 'openai' });
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw errorFromStatus(res.status, res.headers.get('retry-after'), 'openai');
    }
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
      body.usage ? { inputTokens: body.usage.prompt_tokens, outputTokens: body.usage.completion_tokens, estimated: false } : null,
      { inputTokens: reservationTokens(request), outputTokens: request.maxOutputTokens },
    );
    // The request was processed: failures from here on carry its usage, so the budget charges it.
    if (choice?.message?.refusal) throw new ProviderError('invalid_output', { provider: 'openai', issues: ['model refused'], usage });
    if (choice?.finish_reason === 'length') throw new ProviderError('invalid_output', { provider: 'openai', issues: ['output truncated'], usage });
    let output: T;
    try {
      output = parseStructured(text, request.schema, 'openai');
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
