import { findDuplicateKey } from '@cie/contracts';
import type { z } from 'zod';
import { ProviderError } from './errors';

/**
 * The JSON inside a model answer: either the bare text, or exactly one complete ```json (or ```)
 * fence around it. A fence that is opened but not closed, closed but not opened, surrounded by other
 * text, or followed by a second fence is not accepted (E09).
 */
export function unwrapJson(text: string): string | null {
  const t = text.trim();
  if (!t.startsWith('```') && !t.endsWith('```')) return t;
  const m = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/.exec(t);
  if (!m || m[1]!.includes('```')) return null;
  return m[1]!.trim();
}

/**
 * Parses a model's text answer as JSON and validates it. Anything that is not exactly one JSON
 * value fails as invalid_output, and so does an object with a duplicate key (JSON.parse would keep
 * the last one silently; E08). Issue paths are kept (they name fields), never values.
 */
export function parseStructured<T>(text: string, schema: z.ZodType<T>, provider: string, restore: (value: unknown) => unknown = (v) => v): T {
  const inner = unwrapJson(text);
  if (inner === null) throw new ProviderError('invalid_output', { provider, issues: ['malformed code fence'] });
  if (!inner) throw new ProviderError('invalid_output', { provider, issues: ['empty output'] });
  let value: unknown;
  try {
    value = JSON.parse(inner);
  } catch {
    throw new ProviderError('invalid_output', { provider, issues: ['not valid JSON'] });
  }
  if (findDuplicateKey(inner) !== null) throw new ProviderError('invalid_output', { provider, issues: ['duplicate key'] });
  return validateStructured(restore(value), schema, provider);
}

/**
 * Replaces unpaired UTF-16 surrogates in every string with U+FFFD. JSON escapes can carry them, but
 * PostgreSQL text and UTF-8 cannot, so an unrepaired answer would fail (or change) when stored (M314).
 */
export function toWellFormedDeep(value: unknown): unknown {
  if (typeof value === 'string') return value.toWellFormed();
  if (Array.isArray(value)) return value.map(toWellFormedDeep);
  if (value !== null && typeof value === 'object') {
    // defineProperty keeps a key such as "__proto__" an ordinary own key.
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) Object.defineProperty(out, k.toWellFormed(), { value: toWellFormedDeep(v), enumerable: true, configurable: true, writable: true });
    return out;
  }
  return value;
}

/** Every provider's structured output, the mock's included, passes through here before anything uses it. */
export function validateStructured<T>(value: unknown, schema: z.ZodType<T>, provider: string): T {
  const parsed = schema.safeParse(toWellFormedDeep(value));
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
