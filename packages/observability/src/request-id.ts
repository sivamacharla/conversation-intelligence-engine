import { randomUUID } from 'node:crypto';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,64}$/;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * True if a correlation ID carries something that looks like personal data (Phase B): a card number
 * (13-19 Luhn-valid digits, separators allowed), a formatted SSN or phone number, or 10 or more
 * bare digits in a row. Such IDs are replaced by a generated one rather than logged and echoed.
 */
export function looksLikePersonalData(value: string): boolean {
  for (const m of value.matchAll(/(?<!\d)\d(?:[-.:_]?\d){12,18}(?!\d)/g)) if (luhn(m[0].replace(/\D/g, ''))) return true;
  if (/(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/.test(value)) return true;
  if (/(?<!\d)\d{3}[-.]\d{3}[-.]\d{4}(?!\d)/.test(value)) return true;
  return /\d{10,}/.test(value);
}

/** Accept a caller-supplied correlation ID only if it cannot smuggle content into logs. */
export function isSafeRequestId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_REQUEST_ID.test(value) && !looksLikePersonalData(value);
}

export function newRequestId(): string {
  return randomUUID();
}
