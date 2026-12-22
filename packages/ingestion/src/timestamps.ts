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
 *   is kept as the more informative source zone, but only if that zone really had this offset at
 *   that instant; a contradiction is rejected (PD3).
 * - A value without an offset is interpreted in `timezone`, which must then be a valid IANA zone.
 *   A local time that does not exist there (skipped by a daylight-saving change) is rejected, and
 *   one that occurs twice (repeated hour) must carry an explicit offset (PD3).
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
  // "Z" states the instant in UTC without claiming a local offset (RFC 3339/9557), so it never
  // contradicts a zone; a numeric offset does claim one and must match the zone at that instant.
  const isZulu = /[zZ]$/.test(iso);
  if (zone && hasOffset && !isZulu && dt.setZone(zone).offset !== dt.offset) {
    return { ok: false, message: 'started_at has a UTC offset that the timezone did not have at that time; correct one of them' };
  }
  if (zone && !hasOffset) {
    const asWritten = DateTime.fromISO(iso, { zone: 'utc' });
    const sameWallClock =
      asWritten.year === dt.year &&
      asWritten.month === dt.month &&
      asWritten.day === dt.day &&
      asWritten.hour === dt.hour &&
      asWritten.minute === dt.minute &&
      asWritten.second === dt.second;
    if (!sameWallClock) {
      return { ok: false, message: 'started_at is a local time that does not exist in the timezone (skipped by a daylight-saving change)' };
    }
    if (dt.getPossibleOffsets().length > 1) {
      return { ok: false, message: 'started_at is ambiguous in the timezone (a daylight-saving change repeats that hour); add a UTC offset' };
    }
  }
  const utc = dt.toUTC();
  if (utc.year < 2000 || utc.year > 2100) {
    return { ok: false, message: 'started_at is outside the supported range (years 2000-2100)' };
  }
  const sourceTimezone = zone ?? (dt.offset === 0 ? 'UTC' : dt.toFormat('ZZ'));
  return { ok: true, utc: utc.toJSDate(), sourceTimezone };
}
