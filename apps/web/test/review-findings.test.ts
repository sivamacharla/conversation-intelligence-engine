/** Review findings N11-N13 (web formatting and mask spans). Written against ad04d48 before the fixes. */
import { describe, expect, it } from 'vitest';
import { dayToIso, formatDateTime, splitBySpans } from '../src/format';

describe('N11 invalid dates do not throw', () => {
  it.each(['not-a-date', '2026-13-45T99:99:99Z', ''])('formatDateTime(%j)', (value) => {
    expect(() => formatDateTime(value)).not.toThrow();
    expect(formatDateTime(value)).toBe('—');
  });

  it('control: a valid instant is formatted', () => {
    expect(formatDateTime('2026-10-01T10:00:00Z', 'UTC')).toMatch(/Oct 1, 2026/);
  });
});

describe('N12 impossible calendar dates are rejected', () => {
  it.each(['2026-02-30', '2026-04-31', '2025-02-29', '2026-00-10', '2026-13-01'])('dayToIso(%j) is undefined', (day) => {
    expect(dayToIso(day)).toBeUndefined();
  });

  it('controls: real dates, including a leap day', () => {
    expect(dayToIso('2028-02-29')).toBe('2028-02-29T00:00:00.000Z');
    expect(dayToIso('2026-02-28', true)).toBe('2026-03-01T00:00:00.000Z');
  });
});

describe('N13 inconsistent mask spans are ignored, valid ones kept', () => {
  const text = 'call [PHONE] or mail [EMAIL] now';
  const valid = { type: 'PHONE', start: 5, end: 12 };

  it.each([
    ['text does not match the placeholder', { type: 'SSN', start: 5, end: 12 }],
    ['wrong boundaries', { type: 'PHONE', start: 4, end: 12 }],
    ['out of bounds', { type: 'EMAIL', start: 21, end: 999 }],
    ['negative start', { type: 'PHONE', start: -2, end: 5 }],
    ['empty span', { type: 'PHONE', start: 5, end: 5 }],
    ['non-integer offsets', { type: 'PHONE', start: 5.5, end: 12 }],
    ['unknown type', { type: 'SECRET', start: 21, end: 28 }],
  ])('%s', (_name, bad) => {
    const parts = splitBySpans(text, [valid, bad]);
    expect(parts.filter((p) => p.kind === 'redacted')).toEqual([{ kind: 'redacted', value: '[PHONE]', type: 'PHONE' }]);
    expect(parts.map((p) => p.value).join('')).toBe(text);
  });

  it('overlapping spans: only the first of an overlapping pair is used', () => {
    const parts = splitBySpans(text, [valid, { type: 'PHONE', start: 6, end: 13 }]);
    expect(parts.filter((p) => p.kind === 'redacted')).toHaveLength(1);
    expect(parts.map((p) => p.value).join('')).toBe(text);
  });
});
