/**
 * Function-level review findings N01-N08 (cross-turn and pattern redaction). Each test states the
 * expected behaviour; they were written against ad04d48 before the fixes.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../src/limits';
import { normalizeRecord } from '../src/record';
import { redactText } from '../src/redact';

function stored(transcript: string) {
  const result = normalizeRecord({ rowNumber: 2, fields: { external_id: 'n-1', started_at: '2026-10-01T10:00:00Z', transcript } }, DEFAULT_LIMITS);
  if (!result.ok) throw new Error(`unexpected rejection: ${result.rejection.code}`);
  return result.value;
}

const digitsLeft = (text: string) => text.replace(/\[[A-Z_]+\]/g, '').replace(/\D/g, '');

describe('N01 speaker aliases of one role are one speaker for cross-turn masking', () => {
  it('a card split between "Customer" and "Caller" turns is masked', () => {
    const value = stored('Customer: my card is 4111 1111\nAgent: go on\nCaller: 1111 1111');
    expect(digitsLeft(value.transcriptText)).toBe('');
    expect(value.redactionCounts.CARD).toBe(2);
  });

  it('control: two different numbered speakers are not merged when other speech separates them', () => {
    const value = stored('Speaker 1: my code is 4111 1111\nSpeaker 3: we were told to wait\nSpeaker 2: 1111 1111');
    expect(value.redactionCounts.CARD).toBeUndefined();
  });
});

describe('N02 phone numbers split at irregular positions', () => {
  it('"2025" and "550100" across customer turns are masked as a phone number', () => {
    const value = stored('Customer: my phone number is 2025\nAgent: mhm\nCustomer: 550100');
    expect(digitsLeft(value.transcriptText)).toBe('');
    expect(value.redactionCounts.PHONE).toBe(2);
  });
});

describe('N03 unrelated numbers in different contexts are not merged into a card', () => {
  it('store number, quantities and a warehouse code answered to different questions stay', () => {
    const transcript = [
      'Customer: My store number is 4111',
      'Agent: Thanks, and which product are you calling about today?',
      'Customer: 1111',
      'Agent: How many units did you order last month?',
      'Customer: 1111',
      'Agent: And the warehouse code from your invoice?',
      'Customer: 1111',
    ].join('\n');
    const value = stored(transcript);
    expect(value.redactionCounts.CARD).toBeUndefined();
    expect(digitsLeft(value.transcriptText)).toBe('4111111111111111');
  });

  it('control: the same digits dictated as one card number are masked', () => {
    const value = stored('Agent: Please read me the card number.\nCustomer: 4111\nAgent: ok\nCustomer: 1111\nAgent: yes\nCustomer: 1111\nAgent: and\nCustomer: 1111');
    expect(value.redactionCounts.CARD).toBe(4);
  });
});

describe('N04-N07 separators and digit forms inside one turn', () => {
  it.each([
    ['N04 card with repeated spaces', 'Card 4111  1111  1111  1111 please', 'CARD'],
    ['N04 card with three spaces', 'Card 4111   1111   1111   1111', 'CARD'],
    ['N05 phone with repeated spaces', 'Call 415  555  0134 today', 'PHONE'],
    ['N05 phone with spaces around dashes', 'Call 415 - 555 - 0134', 'PHONE'],
    ['N06 card with dots', 'Card 4111.1111.1111.1111 thanks', 'CARD'],
    ['N07 mathematical bold digits (card)', 'Card \u{1D7D2}\u{1D7CF}\u{1D7CF}\u{1D7CF} \u{1D7CF}\u{1D7CF}\u{1D7CF}\u{1D7CF} \u{1D7CF}\u{1D7CF}\u{1D7CF}\u{1D7CF} \u{1D7CF}\u{1D7CF}\u{1D7CF}\u{1D7CF}', 'CARD'],
    ['N07 mathematical sans digits (phone)', 'Call \u{1D7E6}\u{1D7E3}\u{1D7E7}-\u{1D7E7}\u{1D7E7}\u{1D7E7}-\u{1D7E2}\u{1D7E3}\u{1D7E5}\u{1D7E6}', 'PHONE'],
    ['N07 segmented digits (SSN)', 'SSN \u{1FBF1}\u{1FBF2}\u{1FBF3}-\u{1FBF4}\u{1FBF5}-\u{1FBF6}\u{1FBF7}\u{1FBF8}\u{1FBF9}', 'SSN'],
  ])('%s is masked', (_name, text, type) => {
    const result = redactText(text);
    expect(result.counts[type as 'CARD'], result.text).toBe(1);
  });

  it('controls: ordinary numbers with spaces or dots stay', () => {
    for (const text of ['Version 2.3.4 shipped', 'Total 120  45 items', 'Room 4111 floor 2', 'price 1.111.111']) {
      expect(redactText(text).counts, text).toEqual({});
    }
  });
});

describe('N08 a continuation phrase before the rest of a split number', () => {
  it.each([
    'Customer: the card is 4111 1111\nAgent: go on\nCustomer: the remaining digits are 1111 1111',
    'Customer: card 4111 1111\nAgent: and the rest?\nCustomer: rest is 1111 1111',
    'Customer: my card starts 4111 1111\nAgent: ok\nCustomer: and then 1111 1111',
  ])('"%s" is masked', (transcript) => {
    const value = stored(transcript);
    expect(digitsLeft(value.transcriptText)).toBe('');
    expect(value.redactionCounts.CARD).toBe(2);
  });
});
