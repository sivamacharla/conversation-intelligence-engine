import { describe, expect, it } from 'vitest';
import { describeReason, evidenceParts, formatShare } from '../src/format';

describe('evidenceParts', () => {
  it('splits around a span that matches its quote', () => {
    expect(evidenceParts('I was charged twice this month.', 6, 19, 'charged twice')).toEqual(['I was ', 'charged twice', ' this month.']);
  });

  it('refuses spans that are out of range, empty, fractional or do not match the quote', () => {
    const text = 'short text';
    expect(evidenceParts(text, -1, 3, 'sho')).toBeNull();
    expect(evidenceParts(text, 0, 99, text)).toBeNull();
    expect(evidenceParts(text, 3, 3, '')).toBeNull();
    expect(evidenceParts(text, 0.5, 3, 'sho')).toBeNull();
    expect(evidenceParts(text, 0, 5, 'other')).toBeNull();
  });

  it('works in UTF-16 code units, as the API reports offsets', () => {
    const text = 'Le service est coupé 😕 depuis lundi';
    const start = text.indexOf('😕');
    expect(evidenceParts(text, start, start + 2, '😕')?.[1]).toBe('😕');
    expect(evidenceParts(text, start, start + 1, '😕')).toBeNull();
  });
});

describe('formatShare and describeReason', () => {
  it('formats shares and rejects nonsense', () => {
    expect(formatShare(0.426)).toBe('43%');
    expect(formatShare(1)).toBe('100%');
    expect(formatShare(-0.1)).toBe('—');
    expect(formatShare(Number.NaN)).toBe('—');
    expect(formatShare(2)).toBe('—');
  });

  it('turns stored codes into readable text', () => {
    expect(describeReason('evidence_in_suspected_injection')).toMatch(/instruct the model/);
    expect(describeReason('critic_fail:quote_does_not_support_value')).toBe('Reviewer fail: quote does not support value.');
    expect(describeReason('some_new_code')).toBe('some new code');
  });
});
