import { describe, expect, it } from 'vitest';
import { qs } from '../src/api';
import { dayToIso, describeJobError, formatBytes, formatClock, splitRedactions } from '../src/format';
import { recoveryText } from '../src/pages/Actions';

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

describe('Milestone 3 formatting', () => {
  it('splitCitations links only known sources and keeps everything else as text', async () => {
    const { splitCitations } = await import('../src/format');
    expect(splitCitations('Billing rose [r1], see [e2] and [r9].', new Set(['r1', 'e2']))).toEqual([
      { kind: 'text', value: 'Billing rose ' },
      { kind: 'cite', id: 'r1' },
      { kind: 'text', value: ', see ' },
      { kind: 'cite', id: 'e2' },
      { kind: 'text', value: ' and [r9].' },
    ]);
    expect(splitCitations('<img src=x onerror=alert(1)> [r1]', new Set(['r1']))[0]).toEqual({ kind: 'text', value: '<img src=x onerror=alert(1)> ' });
    expect(splitCitations('', new Set())).toEqual([]);
  });

  it('formatRate shows the interval, and a dash without a denominator', async () => {
    const { formatRate } = await import('../src/format');
    expect(formatRate({ rate: 0.4234, low: 0.36, high: 0.481 })).toBe('42% (36–48%)');
    expect(formatRate({ rate: 0.5, low: null, high: null })).toBe('50%');
    expect(formatRate({ rate: null, low: null, high: null })).toBe('—');
  });

  it('formatPoints signs percentage-point differences', async () => {
    const { formatPoints } = await import('../src/format');
    expect(formatPoints(0.062)).toBe('+6.2 pts');
    expect(formatPoints(-0.165)).toBe('−16.5 pts');
    expect(formatPoints(0)).toBe('±0.0 pts');
    expect(formatPoints(null)).toBe('—');
  });
});

describe('job errors and action recovery', () => {
  it('names every error a job can end with, and never shows an inherited property as one', () => {
    expect(describeJobError('no_speech')).toBe('No speech was found in the recording.');
    expect(describeJobError('some_new_code')).toBe('Error: some new code.');
    expect(describeJobError('constructor')).toBe('Error: constructor.');
    // Every reason a recording can end with, spelled as the server sends it.
    const sent = ['empty_audio', 'unsupported_format', 'extension_mismatch', 'corrupted_audio', 'too_short', 'too_long', 'upload_missing', 'upload_damaged', 'upload_foreign', 'storage_unavailable', 'conversation_deleted', 'spending_limit', 'authorization_revoked', 'attempts_exhausted', 'worker_lost', 'internal_error', ...['no_speech', 'invalid_output', 'timeout', 'rate_limited', 'auth', 'unavailable', 'rejected'].map((k) => `transcription_${k}`)];
    expect(sent.filter((code) => describeJobError(code).startsWith('Error:'))).toEqual([]);
  });

  const execution = (attempt: number, errorCode: string | null = null) => ({ status: 'running', attempt, result: null, errorCode });
  it.each([
    ['approved', null, /A worker picks it up/],
    ['executing', execution(1), /another one takes over/],
    ['executing', execution(2, 'worker_lost'), /^Attempt 2 is running: earlier, /],
    ['executing', execution(2), /after an earlier one was interrupted/],
    ['failed', execution(3, 'attempts_exhausted'), /^Stopped after 3 attempts: .*Nothing was created\./],
    ['failed', execution(1), /^Stopped after 1 attempt\. Nothing was created\./],
    ['executed', execution(2), /^Done on attempt 2\. The interrupted attempts created nothing\.$/],
  ] as const)('%s explains what happens next', (status, e, text) => {
    expect(recoveryText({ status, execution: e })).toMatch(text);
  });
  it('says nothing when there is nothing to recover from', () => {
    expect(recoveryText({ status: 'executed', execution: execution(1) })).toBeNull();
    expect(recoveryText({ status: 'pending_approval', execution: null })).toBeNull();
  });
});
