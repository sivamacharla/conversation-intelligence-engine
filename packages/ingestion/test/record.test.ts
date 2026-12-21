import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../src/limits';
import { normalizeRecord } from '../src/record';

const base = {
  external_id: 'conv-001',
  started_at: '2026-02-03T09:15:00-08:00',
  product: 'Home Internet',
  region: 'west',
  transcript: 'Agent: Thanks for calling.\nCustomer: My bill doubled, call me at 415-555-0100.',
};

function rejectionOf(fields: Record<string, unknown>) {
  const result = normalizeRecord({ rowNumber: 7, fields }, DEFAULT_LIMITS);
  if (result.ok) throw new Error('expected a rejection');
  return result.rejection;
}

describe('normalizeRecord', () => {
  it('normalises a valid record and redacts before storage', () => {
    const result = normalizeRecord({ rowNumber: 2, fields: base }, DEFAULT_LIMITS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.startedAt.toISOString()).toBe('2026-02-03T17:15:00.000Z');
    expect(result.value.segments).toHaveLength(2);
    expect(result.value.transcriptText).toContain('[PHONE]');
    expect(result.value.transcriptText).not.toContain('555-0100');
    expect(result.value.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives the same content hash for the same conversation in CSV-style text or JSONL segments', () => {
    const asText = normalizeRecord({ rowNumber: 2, fields: base }, DEFAULT_LIMITS);
    const asSegments = normalizeRecord(
      {
        rowNumber: 2,
        fields: {
          ...base,
          transcript: undefined,
          segments: [
            { speaker: 'Agent', text: 'Thanks for calling.' },
            { speaker: 'Customer', text: 'My bill doubled, call me at 415-555-0100.' },
          ],
        },
      },
      DEFAULT_LIMITS,
    );
    expect(asText.ok && asSegments.ok && asText.value.contentHash === asSegments.value.contentHash).toBe(true);
  });

  it('changes the hash when content changes', () => {
    const a = normalizeRecord({ rowNumber: 2, fields: base }, DEFAULT_LIMITS);
    const b = normalizeRecord({ rowNumber: 2, fields: { ...base, transcript: `${base.transcript}!` } }, DEFAULT_LIMITS);
    expect(a.ok && b.ok && a.value.contentHash !== b.value.contentHash).toBe(true);
  });

  it('treats blank optional metadata as missing', () => {
    const result = normalizeRecord({ rowNumber: 2, fields: { ...base, product: '  ', region: undefined } }, DEFAULT_LIMITS);
    expect(result.ok && result.value.product === null && result.value.region === null).toBe(true);
  });

  it.each([
    [{ ...base, external_id: '' }, 'missing_field', 'external_id'],
    [{ ...base, external_id: 'has space' }, 'invalid_external_id', 'external_id'],
    [{ ...base, external_id: "x'; DROP TABLE conversations;--" }, 'invalid_external_id', 'external_id'],
    [{ ...base, started_at: undefined }, 'missing_field', 'started_at'],
    [{ ...base, started_at: 'last tuesday' }, 'invalid_timestamp', 'started_at'],
    [{ ...base, timezone: 'Nowhere/Land', started_at: '2026-01-01T10:00:00' }, 'invalid_timestamp', 'timezone'],
    [{ ...base, transcript: '   ' }, 'missing_field', 'transcript'],
    [{ ...base, segments: [{ text: 'hi' }] }, 'ambiguous_transcript', 'transcript'],
    [{ ...base, transcript: undefined, segments: 'nope' }, 'invalid_field', 'segments'],
    [{ ...base, transcript: undefined, segments: [{ speaker: 'agent' }] }, 'invalid_field', 'segments[0].text'],
    [{ ...base, transcript: undefined, segments: [{ text: 'a', start_ms: 10, end_ms: 5 }] }, 'invalid_field', 'segments[0].end_ms'],
    [{ ...base, transcript: undefined, segments: [{ text: '  ' }] }, 'empty_transcript', 'transcript'],
    [{ ...base, product: '<script>alert(1)</script>' }, 'invalid_field', 'product'],
    [{ ...base, product: 42 }, 'invalid_field', 'product'],
    [{ ...base, transcript: 'x'.repeat(DEFAULT_LIMITS.maxTranscriptChars + 1) }, 'transcript_too_long', 'transcript'],
  ])('rejects invalid input %#', (fields, code, field) => {
    const rejection = rejectionOf(fields);
    expect(rejection.code).toBe(code);
    expect(rejection.field).toBe(field);
    expect(rejection.rowNumber).toBe(7);
  });

  it('never echoes the rejected value in the message', () => {
    const rejection = rejectionOf({ ...base, external_id: 'pat@example.com' });
    expect(rejection.message).not.toContain('pat@example.com');
    expect(rejection.externalId).toBeNull();
  });
});
