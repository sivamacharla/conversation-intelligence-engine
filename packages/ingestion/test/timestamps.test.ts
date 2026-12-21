import { describe, expect, it } from 'vitest';
import { normalizeTimestamp } from '../src/timestamps';

function ok(raw: string, tz: string | null = null) {
  const result = normalizeTimestamp(raw, tz);
  if (!result.ok) throw new Error(result.message);
  return { iso: result.utc.toISOString(), zone: result.sourceTimezone };
}

describe('normalizeTimestamp', () => {
  it('converts explicit offsets to UTC and records the offset', () => {
    expect(ok('2026-02-03T09:15:00-08:00')).toEqual({ iso: '2026-02-03T17:15:00.000Z', zone: '-08:00' });
    expect(ok('2026-02-03T09:15:00Z')).toEqual({ iso: '2026-02-03T09:15:00.000Z', zone: 'UTC' });
    expect(ok('2026-02-03 09:15:00+0530')).toEqual({ iso: '2026-02-03T03:45:00.000Z', zone: '+05:30' });
  });

  it('interprets local times in the given IANA zone, including DST', () => {
    expect(ok('2026-01-15T10:00:00', 'America/Chicago')).toEqual({ iso: '2026-01-15T16:00:00.000Z', zone: 'America/Chicago' });
    expect(ok('2026-07-15T10:00:00', 'America/Chicago')).toEqual({ iso: '2026-07-15T15:00:00.000Z', zone: 'America/Chicago' });
  });

  it('prefers the IANA zone as the recorded source when both are given', () => {
    expect(ok('2026-01-15T10:00:00-06:00', 'America/Chicago').zone).toBe('America/Chicago');
  });

  it.each([
    ['2026-01-15T10:00:00', null, /no UTC offset/],
    ['2026-01-15T10:00:00', 'Mars/Olympus', /IANA zone/],
    ['2026-02-30T10:00:00Z', null, /valid calendar/],
    ['15/01/2026 10:00', null, /ISO-8601/],
    ['1899-01-01T00:00:00Z', null, /supported range/],
    ['2026-01-05-05', null, /ISO-8601/],
  ])('rejects %s (tz %s)', (raw, tz, message) => {
    const result = normalizeTimestamp(raw, tz);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(message);
  });

  it('accepts a date-only value when a zone is given', () => {
    expect(ok('2026-03-01', 'UTC').iso).toBe('2026-03-01T00:00:00.000Z');
  });
});
