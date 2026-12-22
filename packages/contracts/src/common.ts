import { z } from 'zod';

/** Version stamped on persisted rows whose shape is defined by these contracts. */
export const SCHEMA_VERSION = 'cie.v1';

export const Uuid = z.uuid();

/** Non-negative whole number (counters, sizes, offsets). Responses with negative values are rejected (Phase B). */
export const Count = z.number().int().nonnegative();
/** An ISO-8601 instant as the API writes it (toISOString). */
export const Instant = z.iso.datetime({ offset: true });

/** Counts keyed by free-form values (products, regions). Null prototype, so any key is a plain key. */
export function countBag(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

/**
 * A record of counts that keeps every key, including "__proto__", "constructor" and the like.
 * z.record drops a "__proto__" key, which would make a count disappear (E02); this copies the
 * input's own keys into a null-prototype object instead.
 */
export const CountRecord = z
  .custom<Record<string, number>>(
    (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((n) => Number.isSafeInteger(n) && (n as number) >= 0),
    { message: 'expected a record of non-negative whole numbers' },
  )
  .transform((v) => {
    const out = countBag();
    for (const key of Object.keys(v)) out[key] = v[key]!;
    return out;
  });

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
});
export type PageQuery = z.infer<typeof PageQuery>;

export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
