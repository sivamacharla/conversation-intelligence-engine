/** Phase B: log-object depth and correlation IDs. */
import { describe, expect, it } from 'vitest';
import { scrubDeep } from '../src/logger';
import { isSafeRequestId, looksLikePersonalData } from '../src/request-id';

const scrub = (s: string) => s.replace(/\d{13,19}/g, '[CARD]');

describe('B-log: nested objects', () => {
  it('defect: objects beyond the walk depth are truncated, never passed through unscrubbed', () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: 'card 4111111111111111' } } } } } } } };
    const out = JSON.stringify(scrubDeep(deep, scrub));
    expect(out).not.toContain('4111111111111111');
    expect(out).toContain('[Truncated]');
  });

  it('strings at every walked depth and inside arrays are scrubbed', () => {
    const out = JSON.stringify(scrubDeep({ list: [{ note: 'card 4111111111111111' }], s: 'x 5555555555554444' }, scrub));
    expect(out).not.toMatch(/\d{13}/);
  });
});

describe('B-log: correlation IDs', () => {
  it.each(['4111111111111111', '4111-1111-1111-1111', 'req-123-45-6789', 'call-415-555-0134', 'id4155550134'])('defect: "%s" is not accepted', (id) => {
    expect(looksLikePersonalData(id)).toBe(true);
    expect(isSafeRequestId(id)).toBe(false);
  });

  it.each(['req-2026-10-01-001', '5f0c1b2e-7d4a-4c11-9e2b-8a7f6d5c4b3a', 'trace:abc123def456', 'build.20261222.1'])('"%s" is accepted', (id) => {
    expect(isSafeRequestId(id)).toBe(true);
  });
});
