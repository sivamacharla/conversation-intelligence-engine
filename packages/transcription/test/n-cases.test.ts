/** Release-hardening cases for recordings: N401-N404 (contradictory or incomplete files) and P413-P414 (large answers, overlap). */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AudioError, finishTurns, framesMp3, HttpTranscription, inspectAudio, toneWav, TranscriptionError, type AudioProblem } from '../src';

const call = toneWav({ durationMs: 2_000, tones: [{ channel: 0, startMs: 0, endMs: 1_500 }] });
const problem = (audio: Buffer, name: string | null = null): AudioProblem | 'accepted' => {
  try {
    inspectAudio(audio, name);
    return 'accepted';
  } catch (e) {
    if (e instanceof AudioError) return e.code;
    throw e;
  }
};
const edit = (change: (b: Buffer) => void, source = call) => {
  const b = Buffer.from(source);
  change(b);
  return b;
};
/** Changes the bytes of the data chunk and keeps the lengths in the header true. */
const withData = (extra: Buffer) => {
  const b = Buffer.concat([call, extra]);
  b.writeUInt32LE(b.length - 8, 4);
  b.writeUInt32LE(b.length - 44, 40);
  return b;
};

describe('N401 the RIFF length must match the file', () => {
  it.each([
    ['one byte too long', 1],
    ['far too long', 1_000_000],
    ['shorter than the audio it contains', -20_000],
    ['two bytes too short', -2],
  ])('%s: refused', (_name, by) => {
    expect(problem(edit((b) => b.writeUInt32LE(b.length - 8 + by, 4)))).toBe('corrupted_audio');
  });
  it('a zero or "unknown" length, as an interrupted recorder leaves it, is refused', () => {
    for (const size of [0, 0xffff_ffff]) expect(problem(edit((b) => b.writeUInt32LE(size, 4)))).toBe('corrupted_audio');
  });
  it('bytes after the RIFF chunk are refused: nobody inspected them, and they would be sent on', () => {
    expect(problem(Buffer.concat([call, Buffer.from('hidden')]))).toBe('corrupted_audio');
  });
  it('valid files still pass: extra chunks, and a chunk of odd length with or without its padding byte', () => {
    expect(problem(call)).toBe('accepted');
    const list = Buffer.concat([Buffer.from('LIST'), Buffer.from([5, 0, 0, 0]), Buffer.from('INFOx')]);
    for (const tail of [list, Buffer.concat([list, Buffer.alloc(1)])]) {
      const b = Buffer.concat([call, tail]);
      b.writeUInt32LE(b.length - 8, 4);
      expect(problem(b)).toBe('accepted');
    }
  });
});

describe('N402 the byte rate must equal sample rate times block size', () => {
  it.each([0, 1, 31_999, 32_001, 64_000, 0xffff_ffff])('%s bytes per second: refused', (rate) => {
    expect(problem(edit((b) => b.writeUInt32LE(rate, 28)))).toBe('corrupted_audio');
  });
  it('a sample rate changed on its own is caught, so the duration (and the price) cannot be made up', () => {
    // 8 kHz audio labelled 48 kHz would look, and be billed, six times shorter.
    expect(problem(edit((b) => b.writeUInt32LE(48_000, 24)))).toBe('corrupted_audio');
  });
});

describe('N403 the audio must end with a complete sample', () => {
  it.each([1, 2, 3])('%s bytes of a 4-byte stereo sample at the end: refused', (n) => {
    expect(problem(withData(Buffer.alloc(n)))).toBe('corrupted_audio');
  });
  it('one more complete sample is fine', () => {
    expect(problem(withData(Buffer.alloc(4)))).toBe('accepted');
  });
});

describe('N404 an MP3 must end with a complete frame', () => {
  const mp3 = framesMp3(3_000);
  it.each([1, 2, 3, 4, 40, 200, 416])('%s bytes of the next frame at the end: refused, like a WAV cut off mid-upload', (n) => {
    expect(problem(mp3.subarray(0, 417 * 100 + n))).toBe('corrupted_audio');
  });
  it('is refused with an ID3v1 tag after the cut as well', () => {
    const tag = Buffer.concat([Buffer.from('TAG'), Buffer.alloc(125)]);
    expect(problem(Buffer.concat([mp3.subarray(0, 417 * 100 + 200), tag]))).toBe('corrupted_audio');
    expect(problem(Buffer.concat([mp3, tag]))).toBe('accepted');
  });
  it('what encoders really put after the last frame is accepted: zero padding and an APEv2 tag', () => {
    expect(problem(Buffer.concat([mp3, Buffer.alloc(300)]))).toBe('accepted');
    expect(problem(Buffer.concat([mp3, Buffer.from('APETAGEX'), Buffer.from([0xd0, 7, 0, 0]), Buffer.from('TITLE a name')]))).toBe('accepted');
  });
});

type Raw = Parameters<typeof finishTurns>[0][number];
const turn = (speaker: string, startMs: number, endMs: number): Raw => ({ speaker, startMs, endMs, text: 'x', confidence: null });
/** The definition, checked pair by pair. */
const naive = (turns: ReturnType<typeof finishTurns>) => turns.map((t, i) => turns.some((o, j) => i !== j && o.speaker !== t.speaker && o.startMs < t.endMs && t.startMs < o.endMs));

describe('P414 overlapping speakers', () => {
  it('matches the pair-by-pair definition for any turns, zero-length and equal ones included', async () => {
    const any = fc.array(fc.tuple(fc.constantFrom('A', 'B', 'C'), fc.nat(60), fc.nat(25)), { minLength: 1, maxLength: 40 });
    await fc.assert(
      fc.property(any, (raw) => {
        const turns = finishTurns(raw.map(([s, start, length]) => turn(s, start, start + length)), 100);
        expect(turns.map((t) => t.overlaps)).toEqual(naive(turns));
      }),
      { numRuns: Number(process.env.CIE_FUZZ_RUNS ?? 500) },
    );
  });
  it('one long turn under many short ones; the same speaker talking over themselves is not overlap', () => {
    const turns = finishTurns([turn('A', 0, 1_000), ...Array.from({ length: 9 }, (_, i) => turn('B', 100 * i + 10, 100 * i + 60)), turn('B', 1_000, 1_100)], 2_000);
    expect(turns.map((t) => t.overlaps)).toEqual([true, ...Array.from({ length: 9 }, () => true), false]);
    expect(finishTurns([turn('A', 0, 50), turn('A', 10, 60)], 100).map((t) => t.overlaps)).toEqual([false, false]);
  });
  it('the largest answer accepted (20,000 turns) does not block the worker, whose heartbeat would stop', () => {
    const turns = Array.from({ length: 20_000 }, (_, i) => turn(i % 2 ? 'A' : 'A', i, 7_200_000));
    const started = performance.now();
    finishTurns(turns, 7_200_000);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('P413 large answers of a transcription service', () => {
  let body: () => Iterable<string> = () => [];
  let sent = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      sent = 0;
      const parts = body()[Symbol.iterator]();
      const push = () => {
        for (;;) {
          const next = parts.next();
          if (next.done) return void res.end();
          sent += next.value.length;
          if (!res.write(next.value)) return void res.once('drain', push);
        }
      };
      push();
    });
  });
  let provider: HttpTranscription;
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    provider = new HttpTranscription({ apiKey: 'k', model: 'm', pricePerMinuteUsd: 0.01, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  const send = () => provider.transcribe({ audio: call, info: inspectAudio(call, null), timeoutMs: 20_000 });

  it('an answer without end is cut off instead of filling the worker\'s memory', async () => {
    const chunk = `"${'x'.repeat(1_000_000)}",`;
    body = function* () {
      yield '{"segments":[';
      for (let i = 0; i < 200; i++) yield chunk;
      yield '""]}';
    };
    const error = await send().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TranscriptionError);
    expect(error).toMatchObject({ kind: 'invalid_output' });
    expect(sent).toBeLessThan(80_000_000);
  });
  it('a long but reasonable answer is accepted', async () => {
    body = () => [JSON.stringify({ segments: Array.from({ length: 5_000 }, (_, i) => ({ start: i * 0.0003, end: i * 0.0003 + 0.0002, text: `Sentence number ${i}, spoken by someone on a long call.` })) })];
    expect((await send()).turns).toHaveLength(5_000);
  });
});
