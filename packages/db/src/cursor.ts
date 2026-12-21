import { z } from 'zod';

/** Opaque, URL-safe keyset cursor. Decoding treats the content as untrusted. */
export function encodeCursor(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decodeCursor<T extends z.ZodType>(cursor: string, schema: T): z.infer<T> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const result = schema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export const TimeIdCursor = z.object({ t: z.iso.datetime(), id: z.uuid() });
export const RowIdCursor = z.object({ r: z.number().int().min(0), id: z.uuid() });
