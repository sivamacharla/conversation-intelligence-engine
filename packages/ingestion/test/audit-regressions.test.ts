/**
 * Regression tests from the milestone 1 adversarial audit (ingestion layer). Each test states the
 * expected behaviour. They were written against commit 6d215d5 without changing production code,
 * so some of them fail until the matching defect is fixed or the policy is decided.
 */
import { describe, expect, it } from 'vitest';
import { IngestionFileError } from '../src/errors';
import { DEFAULT_LIMITS } from '../src/limits';
import { ingestStream } from '../src/pipeline';
import { normalizeRecord } from '../src/record';
import { REDACTION_TYPES } from '../src/redact';
import { isSpeakerLabel, normalizeSpeaker } from '../src/speakers';
import { normalizeTimestamp } from '../src/timestamps';
import { parseTranscriptText } from '../src/transcript';
import { MemorySink } from './memory-sink';

const ROLES = ['agent', 'customer', 'system', 'unknown'];

function accept(fields: Record<string, unknown>) {
  const result = normalizeRecord(
    { rowNumber: 2, fields: { external_id: 'audit-1', started_at: '2026-10-01T10:00:00Z', ...fields } },
    DEFAULT_LIMITS,
  );
  if (!result.ok) throw new Error(`unexpected rejection: ${result.rejection.code} ${result.rejection.message}`);
  return result.value;
}

async function* bytes(data: Buffer) {
  yield data;
}

async function ingest(data: Buffer | string, fileName: string, sink = new MemorySink()) {
  const summary = await ingestStream({
    source: bytes(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')),
    fileName,
    limits: DEFAULT_LIMITS,
    sink,
  });
  return { summary, sink };
}

describe('ING-01 inherited object properties as speaker labels', () => {
  it.each(['toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', 'propertyIsEnumerable', '__defineGetter__'])(
    '"%s" is not a speaker label and maps to unknown',
    (label) => {
      expect(isSpeakerLabel(label)).toBe(false);
      expect(normalizeSpeaker(label)).toEqual({ role: 'unknown', label: null });
    },
  );

  it.each(['constructor', '__proto__', 'toString'])('a segments[] speaker of "%s" becomes a valid role string', (speaker) => {
    const value = accept({ segments: [{ speaker, text: 'Hello there' }] });
    expect(ROLES).toContain(value.segments[0]?.speaker);
  });
});

describe('ING-02 Unicode separators inside identifiers', () => {
  it.each([
    ['U+2010 hyphen', 'Call 415\u2010555\u20100134 today', '0134'],
    ['U+2013 en dash', 'Call 415\u2013555\u20130134 today', '0134'],
    ['U+00A0 no-break space', 'Call 415\u00A0555\u00A00134 today', '0134'],
    ['U+2011 inside parentheses', 'Call (415)\u2011555\u20110134 today', '0134'],
    ['SSN with en dashes', 'My SSN is 123\u201345\u20136789', '6789'],
    ['card with no-break spaces', 'Card 4111\u00A01111\u00A01111\u00A01111 please', '1111\u00A01111\u00A01111'],
  ])('%s is redacted', (_name, text, leaked) => {
    const value = accept({ transcript: `Customer: ${text}` });
    expect(value.transcriptText).not.toContain(leaked);
  });

  it.each([
    ['full-width card', 'Card \uFF14\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11', '\uFF11\uFF11\uFF11\uFF11'],
    ['full-width SSN', 'SSN \uFF11\uFF12\uFF13-\uFF14\uFF15-\uFF16\uFF17\uFF18\uFF19', '\uFF16\uFF17\uFF18\uFF19'],
  ])('%s is redacted', (_name, text, leaked) => {
    const value = accept({ transcript: `Customer: ${text}` });
    expect(value.transcriptText).not.toContain(leaked);
  });
});

describe('ING-03 out-of-range transcript timestamps', () => {
  it.each(['[12:75] Agent: Hello', '[00:00:60] Agent: Hello', '[25:00:00] Agent: Hello'])('"%s" gets no start time', (line) => {
    expect(parseTranscriptText(line)[0]?.startMs).toBeNull();
  });
});

describe('ING-04 PII split across lines or turns', () => {
  it('a phone number broken across a line inside one turn is redacted', () => {
    const value = accept({ transcript: 'Customer: my number is 415-555\n0134 if you need it' });
    expect(value.transcriptText).not.toMatch(/415\D{0,3}555\D{0,3}0134/);
  });

  it('a card number split across two customer turns is not stored whole', () => {
    const value = accept({ transcript: 'Customer: the card is 4111 1111\nAgent: go on\nCustomer: 1111 1111' });
    expect(value.transcriptText.replace(/\D/g, '')).not.toContain('4111111111111111');
  });
});

describe('ING-05 sensitive values used as external_id', () => {
  it.each(['4111111111111111', '123-45-6789', '415-555-0134'])('external_id "%s" is not stored verbatim', (id) => {
    const result = normalizeRecord(
      { rowNumber: 2, fields: { external_id: id, started_at: '2026-10-01T10:00:00Z', transcript: 'Agent: Hello' } },
      DEFAULT_LIMITS,
    );
    expect(result.ok && result.value.externalId === id).toBe(false);
  });

  it('a rejected row does not echo a card-shaped external_id', () => {
    const result = normalizeRecord(
      { rowNumber: 2, fields: { external_id: '4111111111111111', started_at: 'not a date', transcript: 'Agent: Hello' } },
      DEFAULT_LIMITS,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.rejection.externalId).not.toBe('4111111111111111');
  });
});

describe('ING-06 duplicate JSON keys and CSV headers', () => {
  it('a JSONL row with a repeated "transcript" key is rejected, not silently resolved', async () => {
    const line =
      '{"external_id":"dup-1","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: first version","transcript":"Agent: second version"}\n';
    const { summary, sink } = await ingest(line, 'dup.jsonl');
    expect(summary.accepted).toBe(0);
    expect(sink.rejections).toHaveLength(1);
  });

  it('a JSONL row with a repeated "external_id" key is rejected', async () => {
    const line = '{"external_id":"dup-a","external_id":"dup-b","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: Hi"}\n';
    const { summary } = await ingest(line, 'dup.jsonl');
    expect(summary.accepted).toBe(0);
  });

  it.each([
    ['product,Product', 'external_id,started_at,product,transcript,Product\nc1,2026-10-01T10:00:00Z,Mobile,Agent: Hi,Internet\n'],
    ['timezone,tz', 'external_id,started_at,timezone,transcript,tz\nc1,2026-10-01T10:00:00,UTC,Agent: Hi,America/Chicago\n'],
  ])('a CSV header that maps two columns to the same metadata field (%s) fails the file', async (_name, csv) => {
    await expect(ingest(csv, 'meta.csv')).rejects.toBeInstanceOf(IngestionFileError);
  });

  it('CSV header names are matched case- and spacing-insensitively', async () => {
    const csv = 'EXTERNAL-ID , Started At,  Product ,Transcript\nc1,2026-10-01T10:00:00Z,Mobile Plans,Agent: Hi\n';
    const { summary, sink } = await ingest(csv, 'case.csv');
    expect(summary.accepted).toBe(1);
    expect(sink.stored.get('c1')?.product).toBe('Mobile Plans');
  });
});

describe('ING-07 invalid UTF-8 in CSV', () => {
  it('a CSV row with invalid UTF-8 bytes is rejected like a JSONL row, not stored with U+FFFD', async () => {
    const csv = Buffer.concat([
      Buffer.from('external_id,started_at,transcript\nbad-1,2026-10-01T10:00:00Z,Agent: caf', 'utf8'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('\ngood-1,2026-10-01T10:00:00Z,Agent: fine\n', 'utf8'),
    ]);
    const { summary, sink } = await ingest(csv, 'bad.csv');
    expect(sink.stored.has('good-1')).toBe(true);
    expect(sink.stored.has('bad-1')).toBe(false);
    expect(summary.rejected).toBe(1);
    for (const record of sink.stored.values()) expect(record.transcriptText).not.toContain('\uFFFD');
  });
});

describe('ING-08 time zones and daylight saving time', () => {
  it('a local time that does not exist (spring-forward gap) is rejected', () => {
    expect(normalizeTimestamp('2026-03-08T02:30:00', 'America/Chicago').ok).toBe(false);
  });

  it('an ambiguous local time (fall-back overlap) is rejected rather than guessed', () => {
    expect(normalizeTimestamp('2026-11-01T01:30:00', 'America/Chicago').ok).toBe(false);
  });

  it('an explicit offset that contradicts the given zone is rejected', () => {
    expect(normalizeTimestamp('2026-01-15T09:00:00+05:30', 'America/Chicago').ok).toBe(false);
  });

  it('control: an offset that matches the zone is accepted', () => {
    const result = normalizeTimestamp('2026-01-15T09:00:00-06:00', 'America/Chicago');
    expect(result.ok && result.utc.toISOString()).toBe('2026-01-15T15:00:00.000Z');
  });
});

describe('ING-09 reverse timestamps', () => {
  it('inline transcript timestamps that go backwards are rejected', () => {
    const result = normalizeRecord(
      {
        rowNumber: 2,
        fields: { external_id: 'rev-1', started_at: '2026-10-01T10:00:00Z', transcript: '[05:00] Agent: Hello\n[01:00] Customer: Hi' },
      },
      DEFAULT_LIMITS,
    );
    expect(result.ok).toBe(false);
  });

  it('segments[] start_ms values that go backwards are rejected', () => {
    const result = normalizeRecord(
      {
        rowNumber: 2,
        fields: {
          external_id: 'rev-2',
          started_at: '2026-10-01T10:00:00Z',
          segments: [
            { speaker: 'agent', text: 'Hello', start_ms: 300_000, end_ms: 301_000 },
            { speaker: 'customer', text: 'Hi', start_ms: 60_000, end_ms: 61_000 },
          ],
        },
      },
      DEFAULT_LIMITS,
    );
    expect(result.ok).toBe(false);
  });
});

describe('ING-10 numbered speaker content hashes', () => {
  it('swapping "Speaker 1" and "Speaker 2" changes the content hash', () => {
    const a = accept({ transcript: 'Speaker 1: I want to cancel.\nSpeaker 2: I can help with that.' });
    const b = accept({ transcript: 'Speaker 2: I want to cancel.\nSpeaker 1: I can help with that.' });
    expect(a.segments[0]?.speakerLabel).not.toBe(b.segments[0]?.speakerLabel);
    expect(a.contentHash).not.toBe(b.contentHash);
  });

  it('re-uploading with swapped numbered speakers is a conflict, not a duplicate', async () => {
    const sink = new MemorySink();
    const row = (t: string) => `${JSON.stringify({ external_id: 'spk-1', started_at: '2026-10-01T10:00:00Z', transcript: t })}\n`;
    await ingest(row('Speaker 1: I want to cancel.\nSpeaker 2: I can help.'), 'a.jsonl', sink);
    const second = await ingest(row('Speaker 2: I want to cancel.\nSpeaker 1: I can help.'), 'b.jsonl', sink);
    expect(second.summary.duplicates).toBe(0);
    expect(second.summary.rejected).toBe(1);
  });
});

describe('ING-11 metadata redaction counters', () => {
  it('a value masked in metadata is counted', () => {
    const value = accept({ product: 'Callback 415-555-0134', transcript: 'Agent: Hello' });
    expect(value.product).toBe('Callback [PHONE]');
    expect(value.redactionCounts.PHONE).toBe(1);
  });

  it('the batch summary counts metadata masks', async () => {
    const line = `${JSON.stringify({ external_id: 'm1', started_at: '2026-10-01T10:00:00Z', team: 'Desk 415-555-0134', transcript: 'Agent: Hi' })}\n`;
    const { summary } = await ingest(line, 'meta.jsonl');
    expect(summary.redactionCounts.PHONE).toBe(1);
  });
});

describe('ING-12 literal redaction placeholders in source text', () => {
  // Remediation: PD5 was decided as "preserve the literal text and distinguish real masks by their
  // recorded metadata". The original assertion (tokens in text == mask count) encoded the other
  // option (escape literals) and contradicts that decision, so it now checks the chosen policy.
  it('placeholder-shaped text that was not a redaction is distinguishable from a real mask', () => {
    const value = accept({ transcript: 'Customer: the form literally says [SSN] and [CARD] in the boxes' });
    const tokens = value.transcriptText.match(new RegExp(`\\[(?:${REDACTION_TYPES.join('|')})\\]`, 'g')) ?? [];
    const counted = Object.values(value.redactionCounts).reduce((sum, n) => sum + n, 0);
    const spans = value.segments.flatMap((segment) => segment.redactions);
    expect(tokens.length).toBe(2);
    expect(value.transcriptText).toContain('[SSN] and [CARD]');
    expect(spans).toHaveLength(counted);
    expect(counted).toBe(0);
  });
});
