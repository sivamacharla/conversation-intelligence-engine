import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { IngestionFileError } from '../src/errors';
import { DEFAULT_LIMITS, type IngestionLimits } from '../src/limits';
import { ingestStream } from '../src/pipeline';
import { MemorySink } from './memory-sink';

async function* chunked(text: string, size = 64 * 1024) {
  const data = Buffer.from(text, 'utf8');
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}

function run(text: string, opts: { sink?: MemorySink; fileName?: string; limits?: Partial<IngestionLimits>; chunk?: number; chunkSize?: number } = {}) {
  const sink = opts.sink ?? new MemorySink();
  const promise = ingestStream({
    source: chunked(text, opts.chunk),
    fileName: opts.fileName ?? 'upload.csv',
    limits: { ...DEFAULT_LIMITS, ...opts.limits },
    sink,
    chunkSize: opts.chunkSize,
  });
  return { sink, promise };
}

const CSV = [
  'external_id,started_at,product,transcript',
  'c1,2026-01-05T10:00:00Z,Mobile,"Agent: Hi',
  'Customer: My bill, it is wrong"',
  'c2,2026-01-05T11:00:00Z,Mobile,"Agent: Hello"',
  'c3,2026-01-05T12:00:00Z,Mobile,too,many,columns',
  'c4,not-a-date,Mobile,"Agent: x"',
  'c5,2026-01-05T13:00:00Z,,"Customer: ""quoted"" words, call 415-555-0100"',
  '',
].join('\n');

describe('ingestStream (CSV)', () => {
  it('keeps valid rows, rejects invalid ones with reasons, and reports counts', async () => {
    const { sink, promise } = run(CSV);
    const summary = await promise;
    expect(summary).toMatchObject({ format: 'csv', totalRows: 5, accepted: 3, duplicates: 0, rejected: 2 });
    expect([...sink.stored.keys()]).toEqual(['c1', 'c2', 'c5']);
    expect(sink.rejections.map((r) => [r.rowNumber, r.code])).toEqual(
      expect.arrayContaining([
        [5, 'malformed_csv_row'],
        [6, 'invalid_timestamp'],
      ]),
    );
    expect(sink.stored.get('c1')?.segments.map((s) => s.text)).toEqual(['Hi', 'My bill, it is wrong']);
    expect(sink.stored.get('c5')?.transcriptText).toBe('"quoted" words, call [PHONE]');
    expect(sink.stored.get('c5')?.product).toBeNull();
    expect(summary.fileSha256).toBe(createHash('sha256').update(CSV).digest('hex'));
    expect(summary.byteSize).toBe(Buffer.byteLength(CSV));
  });

  it('gives identical results when the stream arrives in 5-byte chunks', async () => {
    const whole = await run(CSV).promise;
    const tiny = run(CSV, { chunk: 5 });
    expect(await tiny.promise).toEqual(whole);
  });

  it('fails the file (not individual rows) when required columns are missing', async () => {
    const { sink, promise } = run('id,when,body\n1,2,3\n');
    await expect(promise).rejects.toMatchObject({ code: 'invalid_file', message: expect.stringMatching(/started_at, transcript/) });
    expect(sink.stored.size).toBe(0);
  });

  it('recovers after a mid-file stray quote: the broken record absorbs the next line, later rows survive', async () => {
    const text = [
      'external_id,started_at,transcript',
      'ok1,2026-01-05T10:00:00Z,"Agent: fine"',
      'bad,2026-01-05T10:00:00Z,"Agent: never closed',
      'ok2,2026-01-05T10:00:00Z,"Agent: swallowed"',
      'ok3,2026-01-05T10:00:00Z,"Agent: after"',
      '',
    ].join('\n');
    const { sink, promise } = run(text);
    expect(await promise).toMatchObject({ accepted: 2, rejected: 1 });
    expect([...sink.stored.keys()]).toEqual(['ok1', 'ok3']);
    expect(sink.rejections).toEqual([expect.objectContaining({ rowNumber: 4, code: 'malformed_csv_row' })]);
  });

  it('keeps rows before a quote left open at end of file', async () => {
    const text = 'external_id,started_at,transcript\nok1,2026-01-05T10:00:00Z,"Agent: fine"\nbad,2026-01-05T10:00:00Z,"Agent: never closed\n';
    const { sink, promise } = run(text);
    expect(await promise).toMatchObject({ accepted: 1, rejected: 1 });
    expect(sink.rejections).toEqual([expect.objectContaining({ code: 'malformed_csv_row', message: expect.stringMatching(/never closed/) })]);
  });

  it('accepts header aliases and a UTF-8 BOM', async () => {
    const { sink, promise } = run('\uFEFFConversation ID,Timestamp,Text\nx1,2026-01-05T10:00:00Z,"Agent: hi"\n');
    expect((await promise).accepted).toBe(1);
    expect(sink.stored.has('x1')).toBe(true);
  });
});

describe('ingestStream (JSONL)', () => {
  const line = (o: unknown) => JSON.stringify(o);
  const ok = (id: string, text = 'Agent: hello') => ({ external_id: id, started_at: '2026-01-05T10:00:00Z', transcript: text });

  it('skips blank lines and rejects malformed lines individually', async () => {
    const text = [line(ok('j1')), '', '{not json', '[1,2]', line(ok('j2')), `{"external_id":"j3","pad":"${'x'.repeat(300)}"}`, ''].join('\n');
    const { sink, promise } = run(text, { fileName: 'upload.jsonl', limits: { maxLineBytes: 200 } });
    const summary = await promise;
    expect(summary).toMatchObject({ format: 'jsonl', totalRows: 5, accepted: 2, rejected: 3 });
    expect(sink.rejections.map((r) => [r.rowNumber, r.code])).toEqual([
      [3, 'malformed_json'],
      [4, 'not_an_object'],
      [6, 'line_too_long'],
    ]);
  });

  it('counts exact in-file duplicates and rejects same-ID conflicts', async () => {
    const text = [line(ok('d1')), line(ok('d1')), line(ok('d1', 'Agent: different'))].join('\n');
    const { sink, promise } = run(text, { fileName: 'x.jsonl' });
    expect(await promise).toMatchObject({ accepted: 1, duplicates: 1, rejected: 1 });
    expect(sink.rejections[0]).toMatchObject({ rowNumber: 3, code: 'duplicate_in_batch_conflict', externalId: 'd1' });
  });

  it('does not duplicate conversations when the same file is replayed', async () => {
    const text = [line(ok('r1')), line(ok('r2'))].join('\n');
    const first = run(text, { fileName: 'x.jsonl' });
    await first.promise;
    const second = await run(text, { fileName: 'x.jsonl', sink: first.sink }).promise;
    expect(second).toMatchObject({ accepted: 0, duplicates: 2, rejected: 0 });
    expect(first.sink.stored.size).toBe(2);
  });

  it('rejects a replayed external ID whose content changed', async () => {
    const first = run(line(ok('r1')), { fileName: 'x.jsonl' });
    await first.promise;
    const second = await run(line(ok('r1', 'Agent: edited')), { fileName: 'x.jsonl', sink: first.sink }).promise;
    expect(second).toMatchObject({ accepted: 0, rejected: 1 });
    expect(first.sink.rejections.at(-1)?.code).toBe('external_id_conflict');
  });

  it('writes in bounded chunks', async () => {
    const text = ['a', 'b', 'c', 'd', 'e'].map((id) => line(ok(id))).join('\n');
    const { sink, promise } = run(text, { fileName: 'x.jsonl', chunkSize: 2 });
    await promise;
    expect(sink.chunkSizes).toEqual([2, 2, 1]);
  });

  it('stops processing rows beyond the row limit and says how many', async () => {
    const text = ['a', 'b', 'c', 'd', 'e'].map((id) => line(ok(id))).join('\n');
    const { sink, promise } = run(text, { fileName: 'x.jsonl', limits: { maxRows: 3 } });
    expect(await promise).toMatchObject({ totalRows: 5, accepted: 3, rejected: 2 });
    expect(sink.rejections).toEqual([expect.objectContaining({ rowNumber: 4, code: 'row_limit_exceeded', message: expect.stringMatching(/^2 row/) })]);
  });
});

describe('ingestStream (file-level failures)', () => {
  it('refuses audio without touching the sink', async () => {
    const { sink, promise } = run('RIFF....WAVEfmt ', { fileName: 'call.wav' });
    await expect(promise).rejects.toMatchObject({ code: 'unsupported_media_type' });
    expect(sink.chunkSizes).toEqual([]);
  });

  it('stops at the byte limit and reports progress', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => JSON.stringify({ external_id: `p${i}`, started_at: '2026-01-05T10:00:00Z', transcript: 'Agent: hi' }));
    const { promise } = run(rows.join('\n'), { fileName: 'x.jsonl', chunk: 256, chunkSize: 5, limits: { maxUploadBytes: 2048 } });
    const error = (await promise.catch((e: unknown) => e)) as IngestionFileError;
    expect(error).toBeInstanceOf(IngestionFileError);
    expect(error.code).toBe('payload_too_large');
    // Chunks committed before the limit was hit are reported so the batch can record them.
    expect(error.progress).toMatchObject({ format: 'jsonl', accepted: expect.any(Number) });
    expect((error.progress as { accepted: number }).accepted).toBeGreaterThan(0);
  });
});

describe('PII', () => {
  it('stores no planted identifier in text, segments or metadata', async () => {
    const planted = ['jordan.lee@example.com', '415-555-0187', '4111 1111 1111 1111', '000-45-6789', '88412907'];
    const text = JSON.stringify({
      external_id: 'pii1',
      started_at: '2026-01-05T10:00:00Z',
      segments: [
        { speaker: 'customer', text: `Email ${planted[0]}, phone ${planted[1]}, card ${planted[2]}.` },
        { speaker: 'customer', text: `SSN ${planted[3]} and account number ${planted[4]}.` },
      ],
    });
    const { sink, promise } = run(text, { fileName: 'x.jsonl' });
    await promise;
    const serialized = JSON.stringify([...sink.stored.values()]);
    for (const value of planted) expect(serialized).not.toContain(value);
  });

  it('treats prototype-shaped CSV headers as ignored columns', async () => {
    const csv = 'external_id,started_at,transcript,__proto__,constructor\nx-1,2026-10-01T10:00:00Z,"Agent: hi\nCustomer: hello",polluted,bad\n';
    const { promise, sink } = run(csv, { fileName: 'proto.csv' });
    const summary = await promise;
    expect(summary.accepted).toBe(1);
    expect([...sink.stored.keys()]).toEqual(['x-1']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
