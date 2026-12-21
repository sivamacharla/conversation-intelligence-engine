import { describe, expect, it } from 'vitest';
import { qs } from '../src/api';
import { dayToIso, formatBytes, formatClock, splitRedactions } from '../src/format';

describe('splitRedactions', () => {
  it('marks every placeholder and keeps the surrounding text', () => {
    expect(splitRedactions('Email [EMAIL] or call [PHONE].')).toEqual([
      { kind: 'text', value: 'Email ' },
      { kind: 'redacted', value: '[EMAIL]', type: 'EMAIL' },
      { kind: 'text', value: ' or call ' },
      { kind: 'redacted', value: '[PHONE]', type: 'PHONE' },
      { kind: 'text', value: '.' },
    ]);
  });

  it('leaves look-alike brackets alone', () => {
    expect(splitRedactions('[inaudible] [Email] [SPOKEN_NUMBER]')).toEqual([
      { kind: 'text', value: '[inaudible] [Email] ' },
      { kind: 'redacted', value: '[SPOKEN_NUMBER]', type: 'SPOKEN_NUMBER' },
    ]);
  });
});

describe('formatting helpers', () => {
  it('formats sizes, clocks and day bounds', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(25 * 1024 * 1024)).toBe('25 MB');
    expect(formatClock(null)).toBeNull();
    expect(formatClock(83_000)).toBe('01:23');
    expect(dayToIso('2026-10-01')).toBe('2026-10-01T00:00:00.000Z');
    expect(dayToIso('2026-10-31', true)).toBe('2026-11-01T00:00:00.000Z');
    expect(dayToIso('garbage')).toBeUndefined();
  });

  it('builds query strings without empty values', () => {
    expect(qs({ a: 'x y', b: undefined, c: '', d: 3 })).toBe('?a=x+y&d=3');
    expect(qs({})).toBe('');
  });
});
