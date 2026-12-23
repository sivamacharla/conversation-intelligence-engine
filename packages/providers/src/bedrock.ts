import { BedrockRuntimeClient, ConverseCommand, type ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { z } from 'zod';
import { ProviderError, type ProviderErrorKind } from './errors';
import { abortKind, timeoutSignal, validateStructured } from './json';
import { normalizeUsage, reservationTokens, type GenerateRequest, type GenerateResult, type LlmProvider } from './types';

export interface BedrockConfig {
  region: string;
  modelId: string;
  /** Injected in tests; by default a BedrockRuntimeClient using the AWS default credential chain. */
  client?: { send(command: ConverseCommand, options?: { abortSignal?: AbortSignal }): Promise<ConverseCommandOutput> };
}

const SDK_ERRORS: Record<string, ProviderErrorKind> = {
  ThrottlingException: 'rate_limited',
  ServiceQuotaExceededException: 'rate_limited',
  ServiceUnavailableException: 'unavailable',
  InternalServerException: 'unavailable',
  ModelNotReadyException: 'unavailable',
  ModelTimeoutException: 'timeout',
  AccessDeniedException: 'auth',
  UnrecognizedClientException: 'auth',
  ExpiredTokenException: 'auth',
  ResourceNotFoundException: 'model_unavailable',
  ValidationException: 'invalid_request',
};

/**
 * Amazon Bedrock Converse API. Structured output is requested by forcing one tool whose input
 * schema is the required JSON schema; the tool input is then validated with Zod. Opt-in
 * (LLM_PROVIDER=bedrock with BEDROCK_REGION and BEDROCK_MODEL_ID; credentials from the AWS default
 * chain). Not verified against the live service in this repository; tested with a fake client.
 */
export class BedrockProvider implements LlmProvider {
  readonly name = 'bedrock' as const;
  readonly model: string;
  private readonly client: NonNullable<BedrockConfig['client']>;

  constructor(config: BedrockConfig) {
    this.model = config.modelId;
    this.client = config.client ?? new BedrockRuntimeClient({ region: config.region, maxAttempts: 1 });
  }

  async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
    if (request.signal?.aborted) throw new ProviderError('aborted', { provider: 'bedrock' });
    const started = performance.now();
    const signal = timeoutSignal(request.timeoutMs, request.signal);
    const system = request.messages.filter((m) => m.role === 'system').map((m) => ({ text: m.content }));
    const user = request.messages.filter((m) => m.role === 'user').map((m) => ({ text: m.content }));
    const command = new ConverseCommand({
      modelId: this.model,
      system,
      messages: [{ role: 'user', content: user }],
      inferenceConfig: { maxTokens: request.maxOutputTokens, ...(request.temperature === undefined ? {} : { temperature: request.temperature }) },
      toolConfig: {
        tools: [{ toolSpec: { name: request.schemaName, description: 'Return the result in this structure.', inputSchema: { json: z.toJSONSchema(request.schema) as never } } }],
        toolChoice: { tool: { name: request.schemaName } },
      },
    });
    let response: ConverseCommandOutput;
    try {
      response = await this.client.send(command, { abortSignal: signal });
    } catch (error) {
      if (signal.aborted) throw new ProviderError(abortKind(request.signal), { provider: 'bedrock' });
      const name = error instanceof Error ? error.name : '';
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      throw new ProviderError(SDK_ERRORS[name] ?? (status && status >= 500 ? 'unavailable' : 'network'), { provider: 'bedrock', status });
    }
    // Missing or malformed counts become a conservative estimate (E05). The request was processed:
    // failures from here on carry its usage, so the budget charges what it used.
    const usage = normalizeUsage(response.usage ? { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, estimated: false } : null, { inputTokens: reservationTokens(request), outputTokens: request.maxOutputTokens });
    if (response.stopReason === 'max_tokens') throw new ProviderError('invalid_output', { provider: 'bedrock', issues: ['output truncated'], usage });
    const toolUse = response.output?.message?.content?.find((c) => c.toolUse)?.toolUse;
    if (!toolUse) throw new ProviderError('invalid_output', { provider: 'bedrock', issues: ['no structured output'], usage });
    let output: T;
    try {
      output = validateStructured(toolUse.input, request.schema, 'bedrock');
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
