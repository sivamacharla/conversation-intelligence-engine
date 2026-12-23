import { z } from 'zod';

/** Keywords constrained decoding accepts, per provider (documentation of 2026-12-23). */
const KEEP = {
  openai: new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'anyOf', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems']),
  bedrock: new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'anyOf', 'pattern']),
} as const;

type Json = Record<string, unknown>;

/** A limit the provider cannot enforce, said in words so the model can still keep to it. */
function inWords(s: Json): string {
  const notes: string[] = [];
  const bound = (min: unknown, max: unknown, unit: string) => {
    if (typeof min === 'number' && min > 0 && typeof max === 'number') notes.push(`${min} to ${max} ${unit}`);
    else if (typeof max === 'number') notes.push(`at most ${max} ${unit}`);
    else if (typeof min === 'number' && min > 0) notes.push(`at least ${min} ${unit}`);
  };
  bound(s.minLength, s.maxLength, 'characters');
  bound(s.minItems, s.maxItems, 'items');
  const small = (n: unknown): n is number => typeof n === 'number' && Math.abs(n) < Number.MAX_SAFE_INTEGER;
  if (small(s.minimum) && small(s.maximum)) notes.push(`${s.minimum} to ${s.maximum}`);
  else if (small(s.minimum)) notes.push(`${s.minimum} or more`);
  else if (small(s.maximum)) notes.push(`${s.maximum} or less`);
  if (small(s.exclusiveMinimum)) notes.push(`more than ${s.exclusiveMinimum}`);
  return notes.join('; ');
}

/** Whether a schema allows null somewhere of its own accord. */
const mentionsNull = (schema: unknown) => /"null"|"const":null/.test(JSON.stringify(schema));

function convert(node: unknown, target: keyof typeof KEEP, found: { optional: boolean }): Json {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) throw new TypeError('not a schema object');
  const s = node as Json;
  const out: Json = {};
  for (const [key, value] of Object.entries(s)) {
    // Zod writes a discriminated union as oneOf; its branches exclude each other, so anyOf says the same.
    if (key === 'oneOf' || key === 'anyOf') out.anyOf = (value as unknown[]).map((v) => convert(v, target, found));
    else if (key === 'properties') out.properties = Object.fromEntries(Object.entries(value as Json).map(([k, v]) => [k, convert(v, target, found)]));
    else if (key === 'items') out.items = convert(value, target, found);
    else if (key === '$ref' || key === '$defs' || key === 'allOf' || key === 'not') throw new TypeError(`${key} is not supported`);
    else if (KEEP[target].has(key)) out[key] = value;
  }
  if (s.type === 'object') {
    // A record (open keys) cannot be expressed. A property that may be left out is asked for as null.
    if (s.additionalProperties !== false) throw new TypeError('an object must be closed');
    const properties = (out.properties ?? {}) as Json;
    const required = new Set((s.required ?? []) as string[]);
    for (const name of Object.keys(properties)) {
      if (required.has(name)) continue;
      found.optional = true;
      properties[name] = { anyOf: [properties[name], { type: 'null' }] };
    }
    out.properties = properties;
    out.required = Object.keys(properties);
  }
  if (target === 'bedrock') {
    const words = inWords(s);
    if (words) out.description = typeof s.description === 'string' ? `${s.description} (${words})` : words;
  }
  return out;
}

export interface StrictSchema {
  json: Json;
  /** Undoes what the conversion changed: a property answered as null was left out. */
  restore: (value: unknown) => unknown;
}

function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([k, v]) => (v === null ? [] : [[k, withoutNulls(v)]])));
}

const cache = { openai: new WeakMap<z.ZodType, StrictSchema | null>(), bedrock: new WeakMap<z.ZodType, StrictSchema | null>() };

/**
 * The schema in the subset that constrained decoding accepts, or null when it cannot be expressed.
 * Limits the provider does not enforce are only described here; the Zod check after the call still
 * enforces every one of them.
 */
export function strictSchema(schema: z.ZodType, target: keyof typeof KEEP): StrictSchema | null {
  let done = cache[target].get(schema);
  if (done === undefined) {
    try {
      const raw = z.toJSONSchema(schema);
      const found = { optional: false };
      const json = convert(raw, target, found);
      // With nulls of its own as well, an answer would not say which of the two was meant.
      if (found.optional && mentionsNull(raw)) throw new TypeError('null and a missing property cannot be told apart');
      done = { json, restore: found.optional ? withoutNulls : (v) => v };
    } catch {
      done = null;
    }
    cache[target].set(schema, done);
  }
  return done;
}
