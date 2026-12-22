import { z } from 'zod';

/** Version stamped on persisted rows whose shape is defined by these contracts. */
export const SCHEMA_VERSION = 'cie.v1';

export const Uuid = z.uuid();

/** Non-negative whole number (counters, sizes, offsets). Responses with negative values are rejected (Phase B). */
export const Count = z.number().int().nonnegative();
/** An ISO-8601 instant as the API writes it (toISOString). */
export const Instant = z.iso.datetime({ offset: true });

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
