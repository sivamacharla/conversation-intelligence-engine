import { describe, expect, it } from 'vitest';
import { detectFormat } from '../src/detect';
import { splitLines, type Line } from '../src/lines';

async function* chunks(data: Buffer, size: number) {
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}

async function collect(data: string | Buffer, size: number, max = 1024): Promise<Line[]> {
  const out: Line[] = [];
  for await (const line of splitLines(chunks(Buffer.isBuffer(data) ? data : Buffer.from(data), size), max)) out.push(line);
  return out;
}

describe('detectFormat', () => {
  it.each([
    ['{"external_id":"a"}\n', 'data.jsonl', 'jsonl'],
    ['\uFEFF  {"external_id":"a"}', null, 'jsonl'],
    ['external_id,started_at,transcript\n', 'data.csv', 'csv'],
    ['external_id,started_at,transcript\n', 'data.jsonl', 'csv'],
  ])('detects %j as %s', (content, name, format) => {
    expect(detectFormat(Buffer.from(content), name)).toEqual({ ok: true, format });
  });

  it.each([
    [Buffer.from('[{"a":1}]'), 'x.json', 'unsupported_media_type'],
    [Buffer.from('[{"a":1}]'), 'x.jsonl', 'invalid_file'],
    [Buffer.from('   \n  '), 'x.csv', 'invalid_file'],
    [Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]), 'x.csv', 'unsupported_media_type'],
    [Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ', 'latin1'), 'call.csv', 'unsupported_media_type'],
    [Buffer.from('ID3\x04\x00', 'latin1'), null, 'unsupported_media_type'],
    [Buffer.from('external_id'), 'call.mp3', 'unsupported_media_type'],
    [Buffer.from('external_id'), 'evil.exe', 'unsupported_media_type'],
  ])('refuses %#', (head, name, code) => {
    const result = detectFormat(head, name);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(code);
  });

  it('says where recordings go instead of ignoring them', () => {
    const result = detectFormat(Buffer.from('x'), 'call.wav');
    expect(!result.ok && result.message).toMatch(/recording, not a transcript/);
  });
});

describe('splitLines', () => {
  it('handles lines split across tiny chunks, CRLF and a BOM', async () => {
    const lines = await collect('\uFEFFalpha\r\nbravo\ncharlie', 3);
    expect(lines).toEqual([
      { lineNumber: 1, text: 'alpha' },
      { lineNumber: 2, text: 'bravo' },
      { lineNumber: 3, text: 'charlie' },
    ]);
  });

  it('keeps multi-byte characters intact across chunk boundaries', async () => {
    const lines = await collect('héllo wörld 😀\n', 1);
    expect(lines).toEqual([{ lineNumber: 1, text: 'héllo wörld 😀' }]);
  });

  it('reports an over-long line and continues with the next', async () => {
    const lines = await collect(`${'x'.repeat(50)}\nok\n`, 7, 20);
    expect(lines).toEqual([
      { lineNumber: 1, error: 'line_too_long' },
      { lineNumber: 2, text: 'ok' },
    ]);
  });

  it('reports invalid UTF-8', async () => {
    const lines = await collect(Buffer.from([0x61, 0xff, 0x62, 0x0a, 0x63]), 2);
    expect(lines).toEqual([
      { lineNumber: 1, error: 'invalid_utf8' },
      { lineNumber: 2, text: 'c' },
    ]);
  });
});
