import { ProviderError } from './errors';
import { parseStructured } from './json';
import { estimateTokens, type GenerateRequest, type GenerateResult, type LlmProvider } from './types';

/**
 * Deterministic stand-in for a model, used by default, in tests and in CI. It is not a language
 * model: each `purpose` has a handler (supplied by the agents package) that computes an answer from
 * the request's data block with fixed rules. Results show that the workflow and its contracts work;
 * they say nothing about how well a real model would do.
 */
export type MockHandler = (data: unknown, context: { fault: MockFault | null; attempt: number }) => unknown;

export type MockFault =
  | 'empty'
  | 'malformed_json'
  | 'invalid_schema'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'auth'
  /** Passed to the handler, which then behaves as a model that obeyed injected instructions. */
  | 'follow_injection'
  | 'fabricate_evidence'
  | 'foreign_segment'
  | 'bad_confidence'
  | 'unsupported';

export interface MockFaultRule {
  purpose?: string;
  fault: MockFault;
  /** How many matching calls get the fault (default: all). */
  times?: number;
}

export interface MockOptions {
  handlers: Record<string, MockHandler>;
  faults?: MockFaultRule[];
}

/** Data is sent to the model between these markers (see agents/prompts). */
export const DATA_START = '<<<DATA';
export const DATA_END = 'DATA>>>';

export function extractData(text: string): unknown {
  const start = text.lastIndexOf(DATA_START);
  const end = text.lastIndexOf(DATA_END);
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(text.slice(start + DATA_START.length, end));
  } catch {
    return null;
  }
}

export class MockProvider implements LlmProvider {
  readonly name = 'mock' as const;
  readonly model = 'mock-rules-v1';
  private readonly remaining: Array<MockFaultRule & { left: number }>;
  private readonly calls = new Map<string, number>();

  constructor(private readonly options: MockOptions) {
    this.remaining = (options.faults ?? []).map((f) => ({ ...f, left: f.times ?? Number.POSITIVE_INFINITY }));
  }

  private takeFault(purpose: string): MockFault | null {
    const rule = this.remaining.find((r) => r.left > 0 && (!r.purpose || r.purpose === purpose));
    if (!rule) return null;
    rule.left--;
    return rule.fault;
  }

  async generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> {
    const started = performance.now();
    if (request.signal?.aborted) throw new ProviderError('aborted', { provider: 'mock' });
    const attempt = (this.calls.get(request.purpose) ?? 0) + 1;
    this.calls.set(request.purpose, attempt);
    const fault = this.takeFault(request.purpose);
    if (fault === 'rate_limited') throw new ProviderError('rate_limited', { provider: 'mock', status: 429, retryAfterMs: 20 });
    if (fault === 'unavailable') throw new ProviderError('unavailable', { provider: 'mock', status: 503 });
    if (fault === 'auth') throw new ProviderError('auth', { provider: 'mock', status: 401 });
    if (fault === 'timeout') {
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          request.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, request.timeoutMs);
        request.signal?.addEventListener('abort', onAbort, { once: true });
      });
      throw new ProviderError(request.signal?.aborted ? 'aborted' : 'timeout', { provider: 'mock' });
    }
    const input = request.messages.map((m) => m.content).join('\n');
    let text: string;
    if (fault === 'empty') text = '';
    else if (fault === 'malformed_json') text = '{"partial": ';
    else if (fault === 'invalid_schema') text = JSON.stringify({ unexpected: true, schemaVersion: 'v999' });
    else {
      const handler = this.options.handlers[request.purpose];
      if (!handler) throw new ProviderError('invalid_request', { provider: 'mock' });
      text = JSON.stringify(handler(extractData(input), { fault, attempt }));
    }
    const usage = { inputTokens: estimateTokens(input), outputTokens: estimateTokens(text), estimated: true };
    let output: T;
    try {
      output = parseStructured(text, request.schema, 'mock');
    } catch (error) {
      if (error instanceof ProviderError) throw new ProviderError(error.kind, { ...error.details, usage });
      throw error;
    }
    return {
      output,
      usage,
      provider: 'mock',
      model: this.model,
      latencyMs: Math.round(performance.now() - started),
      requestId: null,
      attempts: 1,
    };
  }
}
