/**
 * Regression tests for the milestone 1 remediation, by root cause (see
 * docs/audit/milestone-1-edge-audit.md and docs/audit/milestone-1-remediation.md).
 */
import { describe, expect, it } from 'vitest';
import { IngestionFileError } from '../src/errors';
import { findDuplicateKey } from '../src/json-keys';
import { DEFAULT_LIMITS } from '../src/limits';
import { ingestStream } from '../src/pipeline';
import { normalizeTimestamp } from '../src/timestamps';
import { INVALID_UTF8_MARK, markInvalidUtf8 } from '../src/utf8';
import { MemorySink } from './memory-sink';
import { externalIdLooksSensitive, normalizeRecord } from '../src/record';
import { foldForMatching, redactText, redactWithSpans } from '../src/redact';
import { buildSegments, splitPieces } from '../src/segment';
import { isSpeakerLabel, isSpeakerRole, normalizeSpeaker } from '../src/speakers';
import { normalizeText } from '../src/text';
import { parseTranscriptText } from '../src/transcript';

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const boundaries = (text: string) => new Set([...graphemes.segment(text)].map((g) => g.index).concat(text.length));

function accept(fields: Record<string, unknown>) {
  const result = normalizeRecord(
    { rowNumber: 2, fields: { external_id: 'rem-1', started_at: '2026-10-01T10:00:00Z', ...fields } },
    DEFAULT_LIMITS,
  );
  if (!result.ok) throw new Error(`unexpected rejection: ${result.rejection.code} ${result.rejection.message}`);
  return result.value;
}

describe('D3 speaker labels are looked up without prototype access', () => {
  it.each(['constructor', '__proto__', 'Constructor', '__PROTO__', 'prototype', 'hasownproperty', '__definegetter__'])(
    '"%s" is neither a label nor a role',
    (label) => {
      expect(isSpeakerLabel(label)).toBe(false);
      expect(normalizeSpeaker(label)).toEqual({ role: 'unknown', label: null });
    },
  );

  it('only the four roles pass strict validation', () => {
    for (const role of ['agent', 'customer', 'system', 'unknown']) expect(isSpeakerRole(role)).toBe(true);
    for (const value of ['constructor', 'Agent', '', null, {}, Object]) expect(isSpeakerRole(value)).toBe(false);
  });

  it('numbered speakers keep a normalised number ("Speaker 01" is "speaker 1")', () => {
    expect(normalizeSpeaker('Speaker 01')).toEqual({ role: 'unknown', label: 'speaker 1' });
    expect(normalizeSpeaker('speaker7')).toEqual({ role: 'unknown', label: 'speaker 7' });
  });

  it('a segments[] speaker that is an inherited property name is stored as unknown', () => {
    const value = accept({ segments: [{ speaker: 'constructor', text: 'a' }, { speaker: '__proto__', text: 'b' }] });
    expect(value.segments.map((s) => s.speaker)).toEqual(['unknown', 'unknown']);
  });
});

describe('D3/H2 segment splits never break a user-perceived character', () => {
  const cases: Array<[string, string]> = [
    ['emoji (surrogate pair)', '\u{1F600}'],
    ['ZWJ family emoji', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}'],
    ['flag (regional indicators)', '\u{1F1FA}\u{1F1F8}'],
    ['skin-tone modifier', '\u{1F44D}\u{1F3FD}'],
    ['combining accents', 'e\u0301\u0302'],
    ['Hangul jamo', '\u1100\u1161\u11A8'],
    ['keycap sequence', '1\uFE0F\u20E3'],
  ];
  // Put the cluster across the 1500-unit cut point at every offset it can straddle.
  for (const [name, cluster] of cases) {
    it(`${name} is never split`, () => {
      for (let lead = 1500 - cluster.length; lead <= 1500; lead++) {
        const raw = 'a'.repeat(lead) + cluster + 'b'.repeat(20);
        // Segments hold the canonical (NFC) text, so combining sequences may be composed first.
        const text = normalizeText(raw);
        const result = buildSegments([{ speakerLabel: 'customer', text: raw, startMs: null, endMs: null }], 1500);
        const joined = result.segments.map((s) => s.text).join('');
        expect(joined, `lead ${lead}`).toBe(text);
        for (const segment of result.segments) {
          expect(result.transcriptText.slice(segment.charStart, segment.charEnd)).toBe(segment.text);
          const own = boundaries(segment.text);
          expect(own.has(0) && own.has(segment.text.length)).toBe(true);
        }
        // Every cut position in the original text is a grapheme boundary of the original text.
        const textBoundaries = boundaries(text);
        let offset = 0;
        for (const segment of result.segments.slice(0, -1)) {
          offset += segment.text.length;
          expect(textBoundaries.has(offset), `cut at ${offset} (lead ${lead})`).toBe(true);
        }
      }
    });
  }

  it('one cluster longer than the limit (thousands of combining marks) still splits on a code point boundary', () => {
    const zalgo = `x${'\u0301'.repeat(5000)}`;
    const pieces = splitPieces(zalgo, 1500);
    expect(pieces.map((p) => p.text).join('')).toBe(zalgo);
    expect(pieces.length).toBeGreaterThan(1);
  });
});

describe('D11/PD5 masks are complete, located exactly, and distinct from literal text', () => {
  it('a mask that straddles the cut point moves to the next segment intact, with its span', () => {
    for (let lead = 1490; lead <= 1500; lead++) {
      const result = buildSegments([{ speakerLabel: 'customer', text: `${'a'.repeat(lead)}123456789012 tail`, startMs: null, endMs: null }], 1500);
      const spans = result.segments.flatMap((s) => s.redactions.map((r) => ({ ...r, text: s.text.slice(r.start, r.end) })));
      expect(spans, `lead ${lead}`).toEqual([{ type: 'NUMBER', start: expect.any(Number), end: expect.any(Number), text: '[NUMBER]' }]);
    }
  });

  it('literal "[SSN]" typed by a customer is kept and is not a generated mask; a real mask next to it is', () => {
    const value = accept({ transcript: 'Customer: the form says [SSN] here and mine is 123-45-6789.' });
    const segment = value.segments[0]!;
    expect(segment.text).toBe('the form says [SSN] here and mine is [SSN].');
    expect(segment.redactions).toEqual([{ type: 'SSN', start: 37, end: 42 }]);
    expect(value.redactionCounts).toEqual({ SSN: 1 });
  });

  it('spans index the stored text exactly', () => {
    const { text, spans } = redactWithSpans('mail a@example.org, call 415-555-0100, dob is 01/02/1990, account no 88812345');
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual(spans.map((s) => `[${s.type}]`));
    expect(text).toBe('mail [EMAIL], call [PHONE], dob is [DOB], account no [ACCOUNT]');
  });

  it('pre-existing internal marker characters cannot forge a mask', () => {
    const forged = 'x \uFDD0\uFDE0\uFDD1 y 415-555-0100';
    const { text, spans } = redactWithSpans(forged);
    expect(spans).toHaveLength(1);
    expect(text).toContain('[PHONE]');
    expect(normalizeText('a\uFDD0b\uFFFEc')).toBe('abc');
  });
});

describe('D5 Unicode-aware redaction', () => {
  it('folds without changing length', () => {
    const input = '\uFF14\uFF11\uFF15\u2011\u0665\u06F5\u0967\u00A0\uFF20\uFF41';
    const folded = foldForMatching(input);
    expect(folded).toBe('415-551 @a');
    expect(folded.length).toBe(input.length);
  });

  it.each([
    ['Arabic-Indic digits', 'Call \u0664\u0661\u0665-\u0665\u0665\u0665-\u0660\u0661\u0663\u0664', 'PHONE'],
    ['Devanagari digits', 'Call \u096A\u0967\u096B \u096B\u096B\u096B \u0966\u0967\u0969\u096A', 'PHONE'],
    ['soft hyphens', 'Call 415\u00AD555\u00AD0134', 'PHONE'],
    ['minus signs', 'SSN 123\u221245\u22126789', 'SSN'],
    ['figure dash', 'Call 415\u2012555\u20120134', 'PHONE'],
    ['narrow no-break space', 'Call 415\u202F555\u202F0134', 'PHONE'],
    ['phone in parentheses then a dash', 'Call (415)-555-0134', 'PHONE'],
    ['full-width email', 'Mail \uFF50\uFF41\uFF54\uFF20\uFF45\uFF58\uFF41\uFF4D\uFF50\uFF4C\uFF45\uFF0E\uFF43\uFF4F\uFF4D', 'EMAIL'],
    ['card wrapped onto the next line', 'Card 4111 1111\n1111 1111', 'CARD'],
    ['SSN wrapped onto the next line', 'SSN 123-45\n6789', 'SSN'],
  ])('%s are masked', (_name, text, type) => {
    const result = redactText(text);
    expect(result.counts[type as keyof typeof result.counts], result.text).toBe(1);
    expect(result.text).not.toMatch(/[\d\u0660-\u0669\u0966-\u096F\uFF10-\uFF19]{4}/);
  });

  it('keeps the original characters outside masks (labels are not folded)', () => {
    const { text } = redactWithSpans('\uFF24\uFF2F\uFF22: born on 1990-01-02, \uFF4E\uFF4F\uFF54\uFF45 \u2014 ok');
    expect(text).toBe('\uFF24\uFF2F\uFF22: born on [DOB], \uFF4E\uFF4F\uFF54\uFF45 \u2014 ok');
  });

  it('still leaves ordinary numbers and dashes alone', () => {
    const text = 'Order 12 shipped \u2014 3 items, total 49.99, ticket 2024-17.';
    expect(redactText(text)).toEqual({ text, counts: {} });
  });
});

describe('D3 inline transcripts parse the same with or without inherited names', () => {
  it('"Constructor:" continues the previous turn', () => {
    const turns = parseTranscriptText('Agent: a\nConstructor: b\nCustomer: c');
    expect(turns.map((t) => t.speakerLabel)).toEqual(['Agent', 'Customer']);
  });
});

function reject(fields: Record<string, unknown>) {
  const result = normalizeRecord({ rowNumber: 2, fields: { external_id: 'rem-2', started_at: '2026-10-01T10:00:00Z', ...fields } }, DEFAULT_LIMITS);
  if (result.ok) throw new Error('expected a rejection');
  return result.rejection;
}

async function* chunks(parts: Buffer[]) {
  for (const p of parts) yield p;
}

async function collect(source: AsyncGenerator<Buffer>): Promise<string> {
  const out: Buffer[] = [];
  for await (const b of source) out.push(b);
  return Buffer.concat(out).toString('utf8');
}

async function ingest(data: string | Buffer, fileName: string, chunk?: number) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const parts: Buffer[] = [];
  const size = chunk ?? buf.length;
  for (let i = 0; i < buf.length; i += size) parts.push(buf.subarray(i, i + size));
  const sink = new MemorySink();
  const summary = await ingestStream({ source: chunks(parts), fileName, limits: DEFAULT_LIMITS, sink });
  return { summary, sink };
}

describe('D12 numbered speakers are part of the content hash', () => {
  it('hashes differ when numbered speakers are swapped, and stay equal for "Speaker 01" vs "Speaker 1"', () => {
    const a = accept({ transcript: 'Speaker 1: cancel please\nSpeaker 2: sure' });
    const b = accept({ transcript: 'Speaker 2: cancel please\nSpeaker 1: sure' });
    const c = accept({ transcript: 'Speaker 01: cancel please\nSpeaker 02: sure' });
    expect(a.contentHash).not.toBe(b.contentHash);
    expect(a.contentHash).toBe(c.contentHash);
  });

  it('conversations with recognised roles keep their previous hash (Agent and Rep are both agent)', () => {
    const a = accept({ transcript: 'Agent: hello\nCustomer: hi' });
    const b = accept({ transcript: 'Rep: hello\nCaller: hi' });
    expect(a.contentHash).toBe(b.contentHash);
  });
});

describe('D13/PD4 transcript timestamps', () => {
  it.each(['[99:99:99] Agent: a', '[12:75] Agent: a', '[00:00:60] Agent: a', '[25:00:00] Agent: a', '[1:60:00] Agent: a'])(
    '"%s" rejects the row with an explicit reason',
    (transcript) => {
      expect(reject({ transcript })).toMatchObject({ code: 'invalid_field', field: 'transcript' });
    },
  );

  it('accepts long [mm:ss] calls, [h:mm:ss], equal and increasing times', () => {
    const value = accept({ transcript: '[00:05] Agent: a\n[00:05] Customer: b\n[75:30] Agent: c\n[1:16:00] Customer: d' });
    expect(value.segments.map((s) => s.startMs)).toEqual([5_000, 5_000, 4_530_000, 4_560_000]);
  });

  it('rejects backwards times in either input shape and names the field', () => {
    expect(reject({ transcript: '[05:00] Agent: a\n[01:00] Customer: b' })).toMatchObject({ code: 'invalid_field', field: 'transcript' });
    expect(
      reject({ transcript: undefined, segments: [{ text: 'a', start_ms: 5000 }, { text: 'b' }, { text: 'c', start_ms: 1000 }] }),
    ).toMatchObject({ code: 'invalid_field', field: 'segments[2].start_ms' });
  });
});

describe('D14 metadata masks are counted', () => {
  it('counts masks from every metadata field together with the transcript', () => {
    const value = accept({ product: 'Plan 415-555-0134', team: 'Desk 123-45-6789', transcript: 'Customer: mail a@example.org' });
    expect(value.redactionCounts).toEqual({ PHONE: 1, SSN: 1, EMAIL: 1 });
    expect(value.product).toBe('Plan [PHONE]');
  });
});

describe('D15 invalid UTF-8 in CSV', () => {
  it('marks each invalid byte, passes valid multibyte text through, including sequences split across chunks', async () => {
    const text = Buffer.from('caf\u00E9 \u{1F600} \u20AC ok', 'utf8');
    for (let split = 1; split < text.length; split++) {
      const out = await collect(markInvalidUtf8(chunks([text.subarray(0, split), text.subarray(split)])));
      expect(out, `split ${split}`).toBe('caf\u00E9 \u{1F600} \u20AC ok');
    }
    const bad = Buffer.from([0x61, 0xff, 0x62, 0xc3, 0x28, 0xed, 0xa0, 0x80, 0xe2, 0x82]);
    const out = await collect(markInvalidUtf8(chunks([bad])));
    expect(out.startsWith(`a${INVALID_UTF8_MARK}b`)).toBe(true);
    expect([...out].filter((ch) => ch === INVALID_UTF8_MARK).length).toBeGreaterThanOrEqual(5);
    expect(out).not.toContain('\uFFFD');
  });

  it('rejects only the CSV row with invalid bytes, also when the bad bytes straddle a chunk boundary', async () => {
    const csv = Buffer.concat([
      Buffer.from('external_id,started_at,transcript\nok-1,2026-10-01T10:00:00Z,Agent: caf\u00E9\nbad-1,2026-10-01T10:00:00Z,"Agent: ', 'utf8'),
      Buffer.from([0xe2, 0x28, 0xa1]),
      Buffer.from('"\nok-2,2026-10-01T10:00:00Z,Agent: fine\n', 'utf8'),
    ]);
    for (const chunk of [7, 64, csv.length]) {
      const { summary, sink } = await ingest(csv, 'bad.csv', chunk);
      expect([...sink.stored.keys()].sort(), `chunk ${chunk}`).toEqual(['ok-1', 'ok-2']);
      expect(sink.stored.get('ok-1')?.transcriptText).toBe('caf\u00E9');
      expect(summary.rejected).toBe(1);
      expect(sink.rejections[0]).toMatchObject({ code: 'malformed_csv_row', message: 'row is not valid UTF-8' });
    }
  });
});

describe('D16 CSV headers', () => {
  it.each([
    ['region,Region', 'external_id,started_at,transcript,region,Region\nc1,2026-10-01T10:00:00Z,Agent: Hi,west,east\n'],
    ['channel twice', 'external_id,started_at,transcript,channel,channel\nc1,2026-10-01T10:00:00Z,Agent: Hi,voice,chat\n'],
  ])('%s fails the file', async (_name, csv) => {
    await expect(ingest(csv, 'h.csv')).rejects.toBeInstanceOf(IngestionFileError);
  });

  it('repeated unknown columns are still ignored', async () => {
    const { summary } = await ingest('external_id,started_at,transcript,note,note\nc1,2026-10-01T10:00:00Z,Agent: Hi,a,b\n', 'h.csv');
    expect(summary.accepted).toBe(1);
  });
});

describe('D17/PD3 time zones', () => {
  it.each([
    ['spring-forward gap, Chicago', '2026-03-08T02:30:00', 'America/Chicago', /does not exist/],
    ['spring-forward gap, Berlin', '2026-03-29T02:15:00', 'Europe/Berlin', /does not exist/],
    ['fall-back overlap, Chicago', '2026-11-01T01:30:00', 'America/Chicago', /ambiguous/],
    ['fall-back overlap, London', '2026-10-25T01:10:00', 'Europe/London', /ambiguous/],
    ['offset contradicts zone', '2026-01-15T09:00:00+05:30', 'America/Chicago', /offset/],
    ['summer offset in winter', '2026-01-15T09:00:00-05:00', 'America/Chicago', /offset/],
  ])('%s is rejected', (_name, value, zone, message) => {
    const result = normalizeTimestamp(value, zone);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(message);
  });

  it.each([
    ['overlap with an explicit first offset', '2026-11-01T01:30:00-05:00', 'America/Chicago', '2026-11-01T06:30:00.000Z'],
    ['overlap with an explicit second offset', '2026-11-01T01:30:00-06:00', 'America/Chicago', '2026-11-01T07:30:00.000Z'],
    ['summer offset in summer', '2026-07-15T09:00:00-05:00', 'America/Chicago', '2026-07-15T14:00:00.000Z'],
    ['ordinary local time', '2026-07-15T09:00:00', 'America/Chicago', '2026-07-15T14:00:00.000Z'],
    ['UTC with a zone', '2026-07-15T14:00:00Z', 'America/Chicago', '2026-07-15T14:00:00.000Z'],
  ])('%s is accepted', (_name, value, zone, utc) => {
    const result = normalizeTimestamp(value, zone);
    expect(result.ok && result.utc.toISOString()).toBe(utc);
  });
});

describe('PD1 duplicate JSON keys', () => {
  it.each([
    ['top level', '{"a":1,"a":2}', 'a'],
    ['nested object', '{"a":{"b":1,"b":2}}', 'b'],
    ['inside an array element', '{"segments":[{"text":"x","text":"y"}]}', 'text'],
    ['escaped spelling of the same key', '{"transcript":"a","\\u0074ranscript":"b"}', 'transcript'],
  ])('finds a duplicate (%s)', (_name, json, key) => {
    expect(findDuplicateKey(json)).toBe(key);
  });

  it.each([
    ['same key in sibling objects', '{"segments":[{"text":"a"},{"text":"b"}]}'],
    ['key-like text inside a string value', '{"transcript":"\\"transcript\\": no","a":"x,\\"a\\":"}'],
    ['keys that differ only by escape-free case', '{"a":1,"A":2}'],
  ])('does not report %s', (_name, json) => {
    expect(findDuplicateKey(json)).toBeNull();
  });

  it('rejects the row with duplicate_key and names only known fields', async () => {
    const rows = [
      '{"external_id":"d1","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: a","transcript":"Agent: b"}',
      '{"external_id":"d2","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: a","secret 415":1,"secret 415":2}',
      '{"external_id":"d3","started_at":"2026-10-01T10:00:00Z","transcript":"Agent: fine"}',
    ].join('\n');
    const { summary, sink } = await ingest(`${rows}\n`, 'dup.jsonl');
    expect(summary.accepted).toBe(1);
    expect(sink.rejections.map((r) => [r.code, r.field, r.message])).toEqual([
      ['duplicate_key', 'transcript', 'object has a duplicate key "transcript"; each field may appear once'],
      ['duplicate_key', null, 'object has a duplicate key; each field may appear once'],
    ]);
  });
});

describe('L1 identifiers split across one speaker\'s turns', () => {
  const stored = (transcript: string) => accept({ transcript });

  it.each([
    ['card in two turns around an agent turn', 'Customer: the card is 4111 1111\nAgent: go on\nCustomer: 1111 1111', 'CARD', 2],
    ['card read out in four turns', 'Customer: it is 4111\nAgent: ok\nCustomer: 1111\nAgent: yes\nCustomer: 1111\nAgent: and\nCustomer: 1111 thanks', 'CARD', 4],
    ['phone in two turns', 'Customer: my number is 415 555\nAgent: mhm\nCustomer: 0134 if you need it', 'PHONE', 2],
    ['SSN in two turns', 'Customer: ssn is 123-45\nAgent: and the rest\nCustomer: 6789.', 'SSN', 2],
    ['card split between the customer and the agent reading it back', 'Customer: the card starts 4111 1111\nAgent: 1111 1111 is the rest?', 'CARD', 2],
    ['card spread over customer and agent turns', 'Customer: 4111\nAgent: 1111\nCustomer: 1111\nAgent: 1111', 'CARD', 4],
    ['full-width card halves', 'Customer: card \uFF14\uFF11\uFF11\uFF11 \uFF11\uFF11\uFF11\uFF11\nAgent: go on\nCustomer: \uFF11\uFF11\uFF11\uFF11 \uFF11\uFF11\uFF11\uFF11', 'CARD', 2],
  ])('%s is masked in every piece', (_name, transcript, type, pieces) => {
    const value = stored(transcript);
    expect(value.transcriptText.replace(/\[[A-Z_]+\]/g, '').replace(/\D/g, '').length, value.transcriptText).toBeLessThan(4);
    expect(value.redactionCounts[type as 'CARD']).toBe(pieces);
    const spans = value.segments.flatMap((s) => s.redactions.map((r) => s.text.slice(r.start, r.end)));
    expect(spans).toEqual(Array(pieces).fill(`[${type}]`));
  });

  it.each([
    ['ordinary amounts', 'Customer: I paid 120\nAgent: ok\nCustomer: 45 more next week'],
    ['non-identifier digits split between different speakers', 'Customer: my total is 4111 1111\nAgent: 1111 1112 is the reference?'],
    ['a non-Luhn 16-digit total', 'Customer: reference 4111 1111\nAgent: go on\nCustomer: 1111 1112'],
    ['a number followed by words', 'Customer: order 4111 1111\nAgent: ok\nCustomer: items 1111 1111'],
  ])('%s are left alone', (_name, transcript) => {
    const value = stored(transcript);
    expect(value.redactionCounts).toEqual({});
    expect(value.transcriptText).toBe(normalizeText(parseTranscriptText(transcript).map((t) => t.text).join('\n')));
  });

  it('keeps segment offsets exact after masking across turns', () => {
    // Review N03: an intervening turn that asks for something else ends a chain, so the agent turn
    // here is a pure acknowledgement; the email moved into the customer's first turn.
    const value = stored('Customer: email a@example.org, card 4111 1111\nAgent: go on\nCustomer: 1111 1111 done');
    for (const segment of value.segments) {
      expect(value.transcriptText.slice(segment.charStart, segment.charEnd)).toBe(segment.text);
      for (const r of segment.redactions) expect(segment.text.slice(r.start, r.end)).toBe(`[${r.type}]`);
    }
    expect(value.redactionCounts).toEqual({ CARD: 2, EMAIL: 1 });
  });
});

describe('L2 external_id that looks like PII is rejected without being echoed', () => {
  it.each(['4111111111111111', '4111-1111-1111-1111', 'call-5555555555554444', '123-45-6789', 'id-123-45-6789', '415-555-0134', '415.555.0134', '1-415-555-0134'])(
    '"%s" is refused',
    (id) => {
      expect(externalIdLooksSensitive(id)).toBe(true);
      const result = normalizeRecord({ rowNumber: 3, fields: { external_id: id, started_at: '2026-10-01T10:00:00Z', transcript: 'Agent: Hi' } }, DEFAULT_LIMITS);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.rejection).toMatchObject({ code: 'invalid_external_id', field: 'external_id', externalId: null });
        expect(result.rejection.message).not.toContain(id);
      }
    },
  );

  it.each([
    'conv-000123',
    'smoke-000001',
    '4155550134', // bare numeric IDs are allowed (only formatted phone numbers are refused)
    '4111111111111112', // 16 digits, not Luhn-valid
    '9111111111111111', // Luhn-valid but no card network prefix
    '2026-10-01-001',
    'e1a8b7a2-9f3c-4c56-8f1e-6a1d2b3c4d5e',
    'ticket:2024.17',
  ])('"%s" is accepted', (id) => {
    expect(externalIdLooksSensitive(id)).toBe(false);
    expect(accept({ external_id: id, transcript: 'Agent: Hi' }).externalId).toBe(id);
  });
});
