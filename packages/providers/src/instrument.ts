import { SpanStatusCode, trace } from '@opentelemetry/api';
import { ProviderError } from './errors';
import { outputAllowance } from './settings';
import type { GenerateRequest, GenerateResult, LlmProvider, ProviderName, Usage } from './types';

/** What is recorded about each provider call: metadata only, never prompts or answers. */
export interface LlmCallRecord {
  purpose: string;
  provider: ProviderName;
  model: string;
  status: 'succeeded' | 'failed';
  errorKind: string | null;
  inputTokens: number;
  outputTokens: number;
  estimatedUsage: boolean;
  latencyMs: number;
  attempts: number;
}

const tracer = trace.getTracer('cie.providers');

/** Names from the OpenTelemetry conventions for generative AI, so any backend can read the spans. */
const SYSTEM: Record<ProviderName, string> = { mock: 'mock', openai: 'openai', bedrock: 'aws.bedrock' };

const usageAttributes = (usage: Usage) => ({
  'gen_ai.usage.input_tokens': usage.inputTokens,
  'gen_ai.usage.output_tokens': usage.outputTokens,
  ...(usage.reasoningTokens === undefined ? {} : { 'gen_ai.usage.reasoning.output_tokens': usage.reasoningTokens }),
  'llm.usage_estimated': usage.estimated,
});

/**
 * Emits one record per call (for the llm_calls table and usage APIs) and an OpenTelemetry span with
 * the same safe attributes. Spans are no-ops unless an OpenTelemetry SDK is registered.
 */
export function withInstrumentation(provider: LlmProvider, onCall: (record: LlmCallRecord) => void): LlmProvider {
  return {
    name: provider.name,
    model: provider.model,
    settings: provider.settings,
    async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
      return tracer.startActiveSpan(`llm ${request.purpose}`, async (span) => {
        span.setAttributes({
          'llm.purpose': request.purpose,
          'llm.provider': provider.name,
          'llm.model': provider.model,
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': SYSTEM[provider.name],
          'gen_ai.request.model': provider.model,
          'gen_ai.request.max_tokens': outputAllowance(provider, request),
        });
        const started = performance.now();
        try {
          const result = await provider.generate(request);
          span.setAttributes({
            'llm.input_tokens': result.usage.inputTokens,
            'llm.output_tokens': result.usage.outputTokens,
            'llm.attempts': result.attempts,
            ...usageAttributes(result.usage),
            ...(result.requestId ? { 'gen_ai.response.id': result.requestId } : {}),
          });
          onCall({
            purpose: request.purpose,
            provider: result.provider,
            model: result.model,
            status: 'succeeded',
            errorKind: null,
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
            estimatedUsage: result.usage.estimated,
            latencyMs: result.latencyMs,
            attempts: result.attempts,
          });
          return result;
        } catch (error) {
          const kind = error instanceof ProviderError ? error.kind : 'internal';
          // A processed-then-failed request (for example truncated output) still used tokens.
          const usage = error instanceof ProviderError ? error.details.usage : undefined;
          span.setAttributes({ 'error.type': kind, ...(usage ? usageAttributes(usage) : {}) });
          span.setStatus({ code: SpanStatusCode.ERROR, message: kind });
          onCall({
            purpose: request.purpose,
            provider: provider.name,
            model: provider.model,
            status: 'failed',
            errorKind: kind,
            inputTokens: usage?.inputTokens ?? 0,
            outputTokens: usage?.outputTokens ?? 0,
            estimatedUsage: usage?.estimated ?? true,
            latencyMs: Math.round(performance.now() - started),
            attempts: 1,
          });
          throw error;
        } finally {
          span.end();
        }
      });
    },
  };
}
