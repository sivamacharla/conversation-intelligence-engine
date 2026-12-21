import { DateTime, IANAZone } from 'luxon';

export type TimestampResult =
  | { ok: true; utc: Date; sourceTimezone: string }
  | { ok: false; message: string };

const ISO_SHAPE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:[zZ]|[+-]\d{2}(?::?\d{2})?)?)?$/;
const OFFSET_SUFFIX = /(?:[zZ]|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * Normalises a start time to UTC and records the source zone.
 *
 * - A value with an offset (`Z`, `+02:00`) is unambiguous. If an IANA `timezone` is also given, it
 *   is kept as the more informative source zone.
 * - A value without an offset is interpreted in `timezone`, which must then be a valid IANA zone.
 * - Anything else is rejected rather than guessed.
 */
export function normalizeTimestamp(raw: string, timezone: string | null): TimestampResult {
  const value = raw.trim();
  if (!ISO_SHAPE.test(value)) {
    return { ok: false, message: 'started_at must be an ISO-8601 date-time, e.g. 2026-02-03T09:15:00-08:00' };
  }
  const iso = value.replace(' ', 'T');
  const tIndex = iso.indexOf('T');
  const hasOffset = tIndex >= 0 && OFFSET_SUFFIX.test(iso.slice(tIndex + 1));

  let zone: string | null = null;
  if (timezone !== null) {
    if (!IANAZone.isValidZone(timezone)) {
      return { ok: false, message: 'timezone must be an IANA zone name such as America/Chicago' };
    }
    zone = timezone;
  }

  let dt: DateTime;
  if (hasOffset) dt = DateTime.fromISO(iso, { setZone: true });
  else if (zone) dt = DateTime.fromISO(iso, { zone });
  else return { ok: false, message: 'started_at has no UTC offset; add one or provide a timezone' };

  if (!dt.isValid) return { ok: false, message: 'started_at is not a valid calendar date-time' };
  const utc = dt.toUTC();
  if (utc.year < 2000 || utc.year > 2100) {
    return { ok: false, message: 'started_at is outside the supported range (years 2000-2100)' };
  }
  const sourceTimezone = zone ?? (dt.offset === 0 ? 'UTC' : dt.toFormat('ZZ'));
  return { ok: true, utc: utc.toJSDate(), sourceTimezone };
}
