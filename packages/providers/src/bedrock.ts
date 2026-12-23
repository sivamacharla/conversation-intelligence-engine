import { BedrockRuntimeClient, ConverseCommand, type ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { z } from 'zod';
import { ProviderError, type ProviderErrorKind } from './errors';
import { abortKind, parseStructured, timeoutSignal, validateStructured } from './json';
import { strictSchema } from './schema';
import { outputAllowance, settingsFor, type ModelSettings } from './settings';
import { assertFits, normalizeUsage, reservationTokens, type GenerateRequest, type GenerateResult, type LlmProvider } from './types';

export interface BedrockConfig {
  region: string;
  modelId: string;
  /** Defaults to what is known about the model family. */
  settings?: ModelSettings;
  fallback?: LlmProvider;
  /** Injected in tests; by default a BedrockRuntimeClient using the AWS default credential chain. */
  client?: { send(command: ConverseCommand, options?: { abortSignal?: AbortSignal }): Promise<ConverseCommandOutput> };
}

const SDK_ERRORS: Record<string, ProviderErrorKind> = {
  ThrottlingException: 'rate_limited',
  ServiceQuotaExceededException: 'rate_limited',
  ServiceUnavailableException: 'unavailable',
  InternalServerException: 'unavailable',
  ModelErrorException: 'unavailable',
  ModelNotReadyException: 'unavailable',
  ModelTimeoutException: 'timeout',
  AccessDeniedException: 'auth',
  UnrecognizedClientException: 'auth',
  ExpiredTokenException: 'auth',
  ResourceNotFoundException: 'model_unavailable',
  ValidationException: 'invalid_request',
};

/** Cached input is reported apart from the rest. It is on the bill, so it counts as input here. */
function inputOf(u: NonNullable<ConverseCommandOutput['usage']>): number | undefined {
  const cached = [u.cacheReadInputTokens, u.cacheWriteInputTokens].map((n) => (typeof n === 'number' && n > 0 ? n : 0));
  return typeof u.inputTokens === 'number' ? u.inputTokens + cached[0]! + cached[1]! : undefined;
}

/**
 * Amazon Bedrock Converse API. The JSON schema is requested as a structured output, or, for models
 * without it, by forcing one tool with that input schema; either way the answer is then validated
 * with Zod. Opt-in (LLM_PROVIDER=bedrock with BEDROCK_REGION and BEDROCK_MODEL_ID; credentials from
 * the AWS default chain). Not verified against the live service in this repository; tested with a
 * fake client.
 */
export class BedrockProvider implements LlmProvider {
  readonly name = 'bedrock' as const;
  readonly model: string;
  readonly settings: ModelSettings;
  readonly fallback?: LlmProvider;
  private readonly client: NonNullable<BedrockConfig['client']>;

  constructor(config: BedrockConfig) {
    this.model = config.modelId;
    this.settings = config.settings ?? settingsFor('bedrock', config.modelId);
    this.fallback = config.fallback;
    this.client = config.client ?? new BedrockRuntimeClient({ region: config.region, maxAttempts: 1 });
  }

  async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
    if (request.signal?.aborted) throw new ProviderError('aborted', { provider: 'bedrock' });
    assertFits(this, request);
    const { settings } = this;
    const maxTokens = outputAllowance(this, request);
    const strict = settings.structured === 'strict_schema' ? strictSchema(request.asks ?? request.schema, 'bedrock') : null;
    if (settings.structured === 'strict_schema' && !strict) throw new ProviderError('invalid_request', { provider: 'bedrock', issues: ['the output schema cannot be constrained'] });
    const started = performance.now();
    const signal = timeoutSignal(Math.max(request.timeoutMs, settings.minTimeoutMs), request.signal);
    const system = request.messages.filter((m) => m.role === 'system').map((m) => ({ text: m.content }));
    const user = request.messages.filter((m) => m.role === 'user').map((m) => ({ text: m.content }));
    const command = new ConverseCommand({
      modelId: this.model,
      system,
      messages: [{ role: 'user', content: user }],
      inferenceConfig: { maxTokens, ...(request.temperature === undefined || !settings.sendTemperature ? {} : { temperature: request.temperature }) },
      ...(strict || settings.effort !== null
        ? {
            outputConfig: {
              ...(settings.effort === null ? {} : { effort: settings.effort }),
              ...(strict ? { textFormat: { type: 'json_schema' as const, structure: { jsonSchema: { name: request.schemaName, schema: JSON.stringify(strict.json) } } } } : {}),
            },
          }
        : {}),
      ...(strict
        ? {}
        : {
            toolConfig: {
              tools: [{ toolSpec: { name: request.schemaName, description: 'Return the result in this structure.', inputSchema: { json: z.toJSONSchema(request.asks ?? request.schema) as never } } }],
              toolChoice: { tool: { name: request.schemaName } },
            },
          }),
    });
    let response: ConverseCommandOutput;
    try {
      response = await this.client.send(command, { abortSignal: signal });
    } catch (error) {
      if (signal.aborted) throw new ProviderError(abortKind(request.signal), { provider: 'bedrock' });
      const name = error instanceof Error ? error.name : '';
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      // Two validation errors are not about the request being wrong. Only these fixed phrases are looked for.
      const text = name === 'ValidationException' && error instanceof Error ? error.message : '';
      if (/could not be completed to match the schema/.test(text)) throw new ProviderError('invalid_output', { provider: 'bedrock', status, issues: ['the answer did not fit the schema'] });
      if (/(?:input|prompt) is too long|maximum context length/i.test(text)) throw new ProviderError('context_too_large', { provider: 'bedrock', status });
      throw new ProviderError(SDK_ERRORS[name] ?? (status && status >= 500 ? 'unavailable' : 'network'), { provider: 'bedrock', status });
    }
    // Missing or malformed counts become a conservative estimate (E05). The request was processed:
    // failures from here on carry its usage, so the budget charges what it used.
    const u = response.usage;
    const usage = normalizeUsage(u ? { inputTokens: inputOf(u), outputTokens: u.outputTokens, estimated: false } : null, { inputTokens: reservationTokens(request), outputTokens: maxTokens });
    switch (response.stopReason as string | undefined) {
      case 'max_tokens':
        throw new ProviderError('invalid_output', { provider: 'bedrock', issues: ['output truncated'], usage });
      case 'malformed_model_output':
      case 'malformed_tool_use':
        throw new ProviderError('invalid_output', { provider: 'bedrock', issues: ['malformed output'], usage });
      case 'model_context_window_exceeded':
        throw new ProviderError('context_too_large', { provider: 'bedrock', usage });
      // Asking the same again would be paid for again and declined again.
      case 'refusal':
      case 'content_filtered':
      case 'guardrail_intervened':
        throw new ProviderError('refused', { provider: 'bedrock', usage });
    }
    const content = response.output?.message?.content ?? [];
    const toolUse = content.find((c) => c.toolUse)?.toolUse;
    // Thinking comes as blocks of its own, which are not read, kept or logged.
    const text = content.flatMap((c) => (c.text === undefined ? [] : [c.text])).join('');
    if (strict ? !text : !toolUse) throw new ProviderError('invalid_output', { provider: 'bedrock', issues: ['no structured output'], usage });
    let output: T;
    try {
      output = strict ? parseStructured(text, request.schema, 'bedrock', strict.restore) : validateStructured(toolUse!.input, request.schema, 'bedrock');
    } catch (error) {
      if (error instanceof ProviderError) throw new ProviderError(error.kind, { ...error.details, usage });
      throw error;
    }
    return {
      output,
      usage,
      provider: 'bedrock',
      model: this.model,
      latencyMs: Math.round(performance.now() - started),
      requestId: response.$metadata.requestId ?? null,
      attempts: 1,
    };
  }
}
