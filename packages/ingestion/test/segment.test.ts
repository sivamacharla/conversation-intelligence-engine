import { describe, expect, it } from 'vitest';
import { buildSegments, splitLong } from '../src/segment';
import { normalizeSpeaker } from '../src/speakers';
import { normalizeText } from '../src/text';
import { parseTranscriptText } from '../src/transcript';

describe('parseTranscriptText', () => {
  it('splits speaker turns and joins continuation lines', () => {
    const turns = parseTranscriptText('Agent: Hello, how can I help?\r\nCustomer: My bill is wrong.\nIt doubled this month.\nAgent: Let me check.');
    expect(turns.map((t) => [t.speakerLabel, t.text])).toEqual([
      ['Agent', 'Hello, how can I help?'],
      ['Customer', 'My bill is wrong.\nIt doubled this month.'],
      ['Agent', 'Let me check.'],
    ]);
  });

  it('does not treat arbitrary "Word:" prefixes as speakers', () => {
    const turns = parseTranscriptText('Customer: I need help.\nNote: this is my second call.\nAgent: Understood.');
    expect(turns).toHaveLength(2);
    expect(turns[0]?.text).toBe('I need help.\nNote: this is my second call.');
  });

  it('reads optional [mm:ss] and [h:mm:ss] timestamps', () => {
    const turns = parseTranscriptText('[00:05] Agent: Hi\n[1:02:03] Caller: Hello');
    expect(turns.map((t) => t.startMs)).toEqual([5_000, 3_723_000]);
  });

  it('keeps a transcript with no speaker labels as one unknown-speaker turn', () => {
    const turns = parseTranscriptText('hello my internet is down\nsince yesterday');
    expect(turns).toEqual([{ speakerLabel: null, text: 'hello my internet is down\nsince yesterday', startMs: null, endMs: null }]);
  });
});

describe('normalizeSpeaker', () => {
  it('maps aliases and drops unrecognised (possibly personal) labels', () => {
    expect(normalizeSpeaker('Rep')).toEqual({ role: 'agent', label: 'rep' });
    expect(normalizeSpeaker('CALLER')).toEqual({ role: 'customer', label: 'caller' });
    expect(normalizeSpeaker('Speaker 2')).toEqual({ role: 'unknown', label: 'speaker 2' });
    expect(normalizeSpeaker('Jordan Smith')).toEqual({ role: 'unknown', label: null });
    expect(normalizeSpeaker(undefined)).toEqual({ role: 'unknown', label: null });
  });
});

describe('buildSegments', () => {
  it('produces offsets that slice the transcript exactly, after redaction', () => {
    const turns = parseTranscriptText('Agent: Hi, can I get your email?\nCustomer: sure it is pat@example.com 😀\nAgent: Thanks.');
    const { segments, transcriptText, redactionCounts } = buildSegments(turns, 1500);
    expect(segments).toHaveLength(3);
    for (const s of segments) expect(transcriptText.slice(s.charStart, s.charEnd)).toBe(s.text);
    expect(transcriptText).not.toContain('pat@example.com');
    expect(transcriptText).toContain('[EMAIL]');
    expect(redactionCounts).toEqual({ EMAIL: 1 });
    expect(segments.map((s) => s.speaker)).toEqual(['agent', 'customer', 'agent']);
  });

  it('splits an over-long turn and keeps offsets contiguous', () => {
    const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const { segments, transcriptText } = buildSegments([{ speakerLabel: 'customer', text: long, startMs: 1000, endMs: 9000 }], 200);
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.every((s) => s.text.length <= 200)).toBe(true);
    for (const s of segments) expect(transcriptText.slice(s.charStart, s.charEnd)).toBe(s.text);
    expect(segments[0]?.startMs).toBe(1000);
    expect(segments.at(-1)?.endMs).toBe(9000);
    expect(segments.map((s) => s.index)).toEqual(segments.map((_, i) => i));
  });

  it('drops empty turns', () => {
    const { segments } = buildSegments([{ speakerLabel: 'agent', text: '   \n ', startMs: null, endMs: null }], 100);
    expect(segments).toEqual([]);
  });
});

describe('splitLong', () => {
  it('hard-splits text with no spaces', () => {
    expect(splitLong('x'.repeat(25), 10)).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
  });
});

describe('normalizeText', () => {
  it('normalises Unicode, line endings, control and bidi characters', () => {
    expect(normalizeText('Cafe\u0301\r\nline\u0007 two\u202E\t ')).toBe('Café\nline two');
  });

  it('replaces lone surrogates (invalid in Postgres text) but keeps real pairs', () => {
    expect(normalizeText('a\uD800b \uDC00c 😀')).toBe('a\uFFFDb \uFFFDc 😀');
  });
});
