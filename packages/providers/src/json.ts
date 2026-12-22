import type { z } from 'zod';
import { ProviderError } from './errors';

/**
 * Parses a model's text answer as JSON and validates it. Code fences are tolerated; anything else
 * that is not exactly one JSON value fails as invalid_output. Issue paths are kept (they name
 * fields), never values.
 */
export function parseStructured<T>(text: string, schema: z.ZodType<T>, provider: string): T {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (!trimmed) throw new ProviderError('invalid_output', { provider, issues: ['empty output'] });
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    throw new ProviderError('invalid_output', { provider, issues: ['not valid JSON'] });
  }
  return validateStructured(value, schema, provider);
}

export function validateStructured<T>(value: unknown, schema: z.ZodType<T>, provider: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ProviderError('invalid_output', { provider, issues: parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.') || '(root)'}: ${i.code}`) });
  }
  return parsed.data;
}

/** Abort when either the caller's signal fires or the timeout passes. */
export function timeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Distinguishes a caller's cancellation from our own timeout after a fetch/SDK abort. */
export function abortKind(signal: AbortSignal | undefined): 'aborted' | 'timeout' {
  return signal?.aborted ? 'aborted' : 'timeout';
}
