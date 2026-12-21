import { describe, expect, it } from 'vitest';
import { luhnValid, redactText } from '../src/redact';

describe('redactText', () => {
  it.each([
    ['email me at jane.doe+billing@example.com please', 'email me at [EMAIL] please', 'EMAIL'],
    ['card 4111 1111 1111 1111 expires soon', 'card [CARD] expires soon', 'CARD'],
    ['card 4242-4242-4242-4242', 'card [CARD]', 'CARD'],
    ['my ssn is 000-12-3456', 'my ssn is [SSN]', 'SSN'],
    ['call (415) 555-0134 or +1 415.555.0199', 'call [PHONE] or [PHONE]', 'PHONE'],
    ['router at 192.168.10.254 rebooted', 'router at [IP] rebooted', 'IP'],
    ['date of birth is 04/12/1988', 'date of birth is [DOB]', 'DOB'],
    ['I was born on March 3rd, 1990', 'I was born on [DOB]', 'DOB'],
    ['account number is 88412907', 'account number is [ACCOUNT]', 'ACCOUNT'],
    ['policy # AB-773120', 'policy # [ACCOUNT]', 'ACCOUNT'],
    ['it is four one five five five five zero one three four', 'it is [SPOKEN_NUMBER]', 'SPOKEN_NUMBER'],
    ['reference 9384756102938', 'reference [NUMBER]', 'NUMBER'],
  ])('redacts %s', (input, expected, type) => {
    const result = redactText(input);
    expect(result.text).toBe(expected);
    expect(result.counts[type as keyof typeof result.counts]).toBeGreaterThan(0);
  });

  it('keeps ordinary support language intact', () => {
    const text =
      'I was charged $45.99 twice on March 3rd. Order 12345 never arrived, my account is suspended, and I waited 20 minutes on hold. Version 2.3.1 of the app crashes.';
    expect(redactText(text)).toEqual({ text, counts: {} });
  });

  it('does not treat a non-Luhn 16-digit number as a card', () => {
    expect(luhnValid('4111111111111112')).toBe(false);
    expect(redactText('ticket 4111111111111112').text).toBe('ticket [NUMBER]');
  });

  it('is idempotent', () => {
    const once = redactText('mail a@example.org, call 415-555-0100, card 5555555555554444, ssn 000-11-2222').text;
    expect(redactText(once).text).toBe(once);
    expect(once).not.toMatch(/\d{3}/);
  });

  it('counts every occurrence', () => {
    expect(redactText('a@example.com and b@example.com').counts.EMAIL).toBe(2);
  });
});
