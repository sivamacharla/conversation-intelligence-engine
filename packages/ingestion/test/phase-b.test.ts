/**
 * Phase B edge cases (ingestion and privacy). Each test states the expected behaviour; the ones
 * marked "defect" failed on ad04d48 and were fixed, the ones marked "policy" pin a documented choice.
 */
import { describe, expect, it } from 'vitest';
import { IngestionFileError } from '../src/errors';
import { DEFAULT_LIMITS, type IngestionLimits } from '../src/limits';
import { ingestStream } from '../src/pipeline';
import { externalIdLooksSensitive, normalizeRecord } from '../src/record';
import { redactText } from '../src/redact';
import { MemorySink } from './memory-sink';

async function* chunks(data: Buffer, size: number) {
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}

async function ingest(data: string | Buffer, fileName: string, limits: Partial<IngestionLimits> = {}, chunk = 64 * 1024) {
  const sink = new MemorySink();
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const summary = await ingestStream({ source: chunks(buf, chunk), fileName, limits: { ...DEFAULT_LIMITS, ...limits }, sink });
  return { summary, sink };
}

const line = (id: string, extra: object = {}) =>
  `${JSON.stringify({ external_id: id, started_at: '2026-10-01T10:00:00Z', transcript: 'Agent: Hello', ...extra })}\n`;

function record(fields: Record<string, unknown>) {
  return normalizeRecord({ rowNumber: 2, fields: { external_id: 'b-1', started_at: '2026-10-01T10:00:00Z', ...fields } }, DEFAULT_LIMITS);
}

describe('B-ingest: format detection and empty inputs', () => {
  it.each([
    ['2000 spaces', ' '.repeat(2000)],
    ['5000 newlines', '\n'.repeat(5000)],
    ['BOM then 3000 tabs', '\uFEFF' + '\t'.repeat(3000)],
  ])('defect: valid JSONL after %s is detected and its row numbers stay right', async (_name, lead) => {
    for (const chunk of [7, 1024, 64 * 1024]) {
      const { summary, sink } = await ingest(lead + line('ws-1') + '{bad json\n', 'a.jsonl', {}, chunk);
      expect(summary.format, `chunk ${chunk}`).toBe('jsonl');
      expect(summary.accepted).toBe(1);
      const newlines = (lead.match(/\n/g) ?? []).length;
      expect(sink.rejections[0]?.rowNumber).toBe(newlines + 2);
    }
  });

  it.each([
    ['empty file', '', 'a.jsonl', 'The file is empty.'],
    ['blank-only JSONL', '\n \n\t\n', 'a.jsonl', 'The file is empty.'],
    ['header-only CSV', 'external_id,started_at,transcript\n', 'a.csv', 'The file has no data rows.'],
    ['header and blank lines', 'external_id,started_at,transcript\n\n\n', 'a.csv', 'The file has no data rows.'],
  ])('policy: %s is a whole-file invalid_file error', async (_name, data, name, message) => {
    const error = await ingest(data, name).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IngestionFileError);
    expect(error).toMatchObject({ code: 'invalid_file', message });
  });
});

describe('B-ingest: limits with multibyte text', () => {
  it('a file of exactly maxUploadBytes bytes with multibyte characters is accepted; one byte more is refused', async () => {
    const body = line('mb-1', { transcript: 'Customer: café ☕ 🙂 naïve' });
    const size = Buffer.byteLength(body);
    expect(size).toBeGreaterThan(body.length); // multibyte
    const exact = await ingest(body, 'a.jsonl', { maxUploadBytes: size }, 3);
    expect(exact.summary.accepted).toBe(1);
    expect(exact.summary.byteSize).toBe(size);
    await expect(ingest(body + ' ', 'a.jsonl', { maxUploadBytes: size }, 3)).rejects.toMatchObject({ code: 'payload_too_large' });
  });

  it('a transcript of exactly maxTranscriptChars is accepted, one more is rejected; segment count likewise', () => {
    const max = DEFAULT_LIMITS.maxTranscriptChars;
    expect(record({ transcript: 'x'.repeat(max) }).ok).toBe(true);
    expect(record({ transcript: 'x'.repeat(max + 1) })).toMatchObject({ ok: false, rejection: { code: 'transcript_too_long' } });
    const segs = (n: number) => Array.from({ length: n }, (_, i) => ({ speaker: i % 2 ? 'agent' : 'customer', text: `t${i}` }));
    expect(record({ segments: segs(DEFAULT_LIMITS.maxSegments) }).ok).toBe(true);
    expect(record({ segments: segs(DEFAULT_LIMITS.maxSegments + 1) })).toMatchObject({ ok: false, rejection: { code: 'too_many_segments' } });
  });
});

describe('B-ingest: CSV encoding and headers', () => {
  it('policy: invalid UTF-8 only in an ignored column does not reject the row; in a used column it does', async () => {
    const ignored = Buffer.concat([Buffer.from('external_id,started_at,transcript,note\nr1,2026-10-01T10:00:00Z,Agent: hi,x'), Buffer.from([0xff]), Buffer.from('\n')]);
    expect((await ingest(ignored, 'a.csv')).summary).toMatchObject({ accepted: 1, rejected: 0 });
    const used = Buffer.concat([Buffer.from('external_id,started_at,transcript,note\nr1,2026-10-01T10:00:00Z,Agent: h'), Buffer.from([0xff]), Buffer.from('i,x\n')]);
    expect((await ingest(used, 'a.csv')).summary).toMatchObject({ accepted: 0, rejected: 1 });
  });

  it('invalid UTF-8 in an ignored header name is harmless; in a required header the column is missing', async () => {
    const ignoredHeader = Buffer.concat([Buffer.from('external_id,started_at,transcript,no'), Buffer.from([0xff]), Buffer.from('te\nr1,2026-10-01T10:00:00Z,Agent: hi,x\n')]);
    expect((await ingest(ignoredHeader, 'a.csv')).summary.accepted).toBe(1);
    const requiredHeader = Buffer.concat([Buffer.from('external_id,started_at,trans'), Buffer.from([0xff]), Buffer.from('cript\nr1,2026-10-01T10:00:00Z,Agent: hi\n')]);
    await expect(ingest(requiredHeader, 'a.csv')).rejects.toMatchObject({ code: 'invalid_file' });
  });

  it('duplicate required and optional headers both fail the file', async () => {
    await expect(ingest('external_id,started_at,transcript,transcript\nr,2026-10-01T10:00:00Z,a,b\n', 'a.csv')).rejects.toMatchObject({ code: 'invalid_file' });
    await expect(ingest('external_id,started_at,transcript,team,TEAM\nr,2026-10-01T10:00:00Z,a,b,c\n', 'a.csv')).rejects.toMatchObject({ code: 'invalid_file' });
  });
});

describe('B-ingest: JSON structure', () => {
  it('deeply nested JSON (50,000 levels) neither crashes nor hides a duplicate key further in', async () => {
    const deep = `{"external_id":"d1","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: hi","x":${'['.repeat(50_000)}${']'.repeat(50_000)}}\n`;
    expect((await ingest(deep, 'a.jsonl')).summary.accepted).toBe(1);
    const deepDup = `{"external_id":"d2","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: hi","x":${'['.repeat(1000)}{"k":1,"k":2}${']'.repeat(1000)}}\n`;
    const { sink } = await ingest(deepDup, 'a.jsonl');
    expect(sink.rejections.map((r) => r.code)).toEqual(['duplicate_key']);
  });

  it('defect: segments[] with speaker and role naming different speakers is rejected, agreeing ones are fine', () => {
    expect(record({ segments: [{ speaker: 'agent', role: 'customer', text: 'hi' }] })).toMatchObject({
      ok: false,
      rejection: { code: 'invalid_field', field: 'segments[0].role' },
    });
    const same = record({ segments: [{ speaker: 'Rep', role: 'agent', text: 'hi' }] });
    expect(same.ok && same.value.segments[0]?.speaker).toBe('agent');
  });
});

describe('B-ingest: time zones and timestamps', () => {
  it.each([
    ['unknown zone', { started_at: '2026-10-01T10:00:00', timezone: 'Mars/Olympus' }],
    ['ambiguous fall-back time', { started_at: '2026-11-01T01:30:00', timezone: 'America/New_York' }],
    ['offset contradicting zone', { started_at: '2026-07-01T10:00:00+01:00', timezone: 'America/New_York' }],
  ])('%s is rejected as invalid_timestamp', (_name, fields) => {
    expect(record({ transcript: 'Agent: hi', ...fields })).toMatchObject({ ok: false, rejection: { code: 'invalid_timestamp' } });
  });

  it('policy: a fixed UTC offset as the zone is accepted (it is exact and never ambiguous)', () => {
    const result = record({ transcript: 'Agent: hi', started_at: '2026-10-01T10:00:00', timezone: '+05:00' });
    expect(result.ok && result.value.startedAt.toISOString()).toBe('2026-10-01T05:00:00.000Z');
  });

  it('segment end before start is rejected; overlapping turns (cross-talk) are allowed', () => {
    expect(record({ segments: [{ text: 'a', start_ms: 5000, end_ms: 4000 }] })).toMatchObject({ ok: false, rejection: { field: 'segments[0].end_ms' } });
    expect(record({ segments: [{ text: 'a', start_ms: 0, end_ms: 5000 }, { text: 'b', start_ms: 3000, end_ms: 6000 }] }).ok).toBe(true);
  });
});

describe('B-privacy: identifiers and text', () => {
  it('policy: a bare 10-digit number is a valid opaque external_id; formatted phone numbers are not', () => {
    expect(externalIdLooksSensitive('4155550134')).toBe(false);
    expect(externalIdLooksSensitive('(415)555-0134')).toBe(false); // parentheses are not allowed in external_id at all
    expect(record({ external_id: '415-555-0134' }).ok).toBe(false);
  });

  it.each([
    ['accented local part and domain', 'mail josé@exämple.com now'],
    ['CJK address', 'mail 用户@例子.广告 now'],
    ['Cyrillic domain', 'mail ivan@пример.рф now'],
    ['combining marks', 'mail jose\u0301@example.com now'],
  ])('defect: international email (%s) is masked', (_name, text) => {
    expect(redactText(text)).toMatchObject({ text: 'mail [EMAIL] now', counts: { EMAIL: 1 } });
  });

  it.each([
    ['zero-width space', 'card 4111\u200B1111\u200B1111\u200B1111'],
    ['word joiner', 'card 4111\u20601111\u20601111\u20601111'],
    ['ZWJ and ZWNJ', 'card 4111\u200D1111\u200C1111\u200D1111'],
    ['soft hyphens', 'card 4111\u00AD1111\u00AD1111\u00AD1111'],
    ['ideographic spaces', 'card 4111\u30001111\u30001111\u30001111'],
  ])('a card hidden with %s is masked', (_name, text) => {
    const transcript = record({ transcript: `Customer: ${text}` });
    expect(transcript.ok && transcript.value.transcriptText).toBe('card [CARD]');
  });

  it('several identifiers in one conversation are each masked with their own span', () => {
    const result = record({ transcript: 'Customer: mail a@example.org, phone 415-555-0134, card 4111 1111 1111 1111, ssn 123-45-6789' });
    expect(result.ok && result.value.redactionCounts).toEqual({ EMAIL: 1, PHONE: 1, CARD: 1, SSN: 1 });
    if (result.ok) expect(result.value.segments[0]!.redactions.map((r) => r.type)).toEqual(['EMAIL', 'PHONE', 'CARD', 'SSN']);
  });

  it('defect: redaction stays linear on long runs without separators (was quadratic in the email rule)', () => {
    for (const text of ['x'.repeat(200_000), 'a.'.repeat(100_000), `account${' '.repeat(100_000)}12345678`, `${'a'.repeat(100_000)}@`]) {
      const started = performance.now();
      redactText(text);
      expect(performance.now() - started, `${text.slice(0, 12)}...`).toBeLessThan(2_000);
    }
  });

  it('ordinary business text is left alone (false-positive guard)', () => {
    for (const text of [
      'Order 12345678 shipped on 2026-10-01 for 49.99',
      'Ticket INC-2024-0017, priority 2, 3 devices',
      'Plan 5G 100 GB at 25 per month',
      'Call me back after 5 pm on 10/12',
    ]) {
      expect(redactText(text).counts, text).toEqual({});
    }
  });
});
