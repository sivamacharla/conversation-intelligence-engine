/**
 * Independent edge cases from the milestone 1 audit. These tests state the expected behaviour;
 * they were written against commit 6d215d5 without changing production code.
 */
import { describe, expect, it } from 'vitest';
import { detectFormat } from '../src/detect';
import { DEFAULT_LIMITS } from '../src/limits';
import { normalizeRecord } from '../src/record';
import { buildSegments, type SegmentationResult } from '../src/segment';
import { normalizeSpeaker } from '../src/speakers';
import { parseTranscriptText } from '../src/transcript';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function segmentsOf(transcript: string): SegmentationResult {
  return buildSegments(parseTranscriptText(transcript), DEFAULT_LIMITS.maxSegmentChars);
}

function expectWellFormed(result: SegmentationResult): void {
  for (const segment of result.segments) {
    expect(LONE_SURROGATE.test(segment.text), `segment ${segment.index} has a lone surrogate`).toBe(false);
    expect(result.transcriptText.slice(segment.charStart, segment.charEnd)).toBe(segment.text);
  }
  expect(LONE_SURROGATE.test(result.transcriptText)).toBe(false);
}

function storedTranscript(transcript: string): string {
  const result = normalizeRecord(
    { rowNumber: 2, fields: { external_id: 'edge-1', started_at: '2026-10-01T10:00:00Z', transcript } },
    DEFAULT_LIMITS,
  );
  if (!result.ok) throw new Error(`unexpected rejection: ${result.rejection.code}`);
  return result.value.transcriptText;
}

describe('independent edge cases', () => {
  it('1. inherited object properties are not speaker roles', () => {
    expect(normalizeSpeaker('constructor')).toEqual({ role: 'unknown', label: null });
    expect(normalizeSpeaker('__proto__')).toEqual({ role: 'unknown', label: null });
  });

  it('2. a line starting with "Constructor:" does not start a new speaker turn', () => {
    const turns = parseTranscriptText('Agent: Your order is with the builder.\nConstructor: was the word they used.');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain('Constructor: was the word they used.');
  });

  it('3. a 1499-character turn followed by an emoji splits without corrupting the emoji', () => {
    const emoji = '\u{1F600}';
    const result = segmentsOf(`Customer: ${'a'.repeat(1499)}${emoji}`);
    expectWellFormed(result);
    expect(result.transcriptText).toContain(emoji);
  });

  it('4. redaction placeholders are never split across segment boundaries', () => {
    const result = segmentsOf(`Customer: ${'a'.repeat(1496)}123456789012`);
    expectWellFormed(result);
    expect(result.redactionCounts.NUMBER).toBe(1);
    expect(result.segments.some((s) => s.text.includes('[NUMBER]'))).toBe(true);
    for (const segment of result.segments) {
      expect(segment.text).not.toMatch(/\[[A-Z_]*$/);
      expect(segment.text).not.toMatch(/^[A-Z_]*\]/);
    }
  });

  it('5. [99:99:99] is not accepted as a transcript timestamp', () => {
    const turns = parseTranscriptText('[99:99:99] Agent: Hello, how can I help?');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.startMs).toBeNull();
  });

  it('6. a phone number written with non-breaking hyphens (U+2011) is redacted', () => {
    const stored = storedTranscript('Customer: Call me at 415\u2011555\u20110134 please.');
    expect(stored).toContain('[PHONE]');
    expect(stored).not.toContain('0134');
  });

  it('7. a phone number written with full-width digits is redacted', () => {
    const stored = storedTranscript('Customer: My number is \uFF14\uFF11\uFF15 \uFF15\uFF15\uFF15 \uFF10\uFF11\uFF13\uFF14.');
    expect(stored).toContain('[PHONE]');
    expect(stored).not.toContain('\uFF10\uFF11\uFF13\uFF14');
  });

  it('8. ordinary JSONL is still detected as JSONL', () => {
    const head = Buffer.from('{"external_id":"a1","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: Hi"}\n', 'utf8');
    expect(detectFormat(head, 'calls.jsonl')).toEqual({ ok: true, format: 'jsonl' });
  });

  it('9. ordinary emojis are preserved inside segments', () => {
    const result = segmentsOf('Customer: Thanks so much \u{1F600}\u{1F44D}\u{1F3FD} that fixed it!');
    expectWellFormed(result);
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]?.text).toBe('Thanks so much \u{1F600}\u{1F44D}\u{1F3FD} that fixed it!');
  });
});
