/** Final validation findings F01-F03: what may follow the audio, and limits that are not limits. */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AudioError, framesMp3, inspectAudio, toneWav, type AudioLimits, type AudioProblem } from '../src';

const wav = toneWav({ durationMs: 2_000, tones: [{ channel: 0, startMs: 0, endMs: 1_500 }] });
const problem = (audio: Buffer, limits?: AudioLimits): AudioProblem | 'accepted' => {
  try {
    inspectAudio(audio, null, limits);
    return 'accepted';
  } catch (e) {
    if (e instanceof AudioError) return e.code;
    throw e;
  }
};
/** Appends bytes after the audio and keeps the RIFF length true, so only the bytes themselves can be wrong. */
const after = (tail: Buffer) => {
  const b = Buffer.concat([wav, tail]);
  b.writeUInt32LE(b.length - 8, 4);
  return b;
};
const chunk = (id: string, body: Buffer, size = body.length) => {
  const h = Buffer.alloc(8);
  h.write(id, 0, 'latin1');
  h.writeUInt32LE(size, 4);
  return Buffer.concat([h, body, Buffer.alloc(body.length % 2)]);
};

describe('F01 chunks after the audio must be intact', () => {
  it.each<[string, Buffer]>([
    ['a chunk longer than the file', chunk('LIST', Buffer.from('INFOabcd'), 5_000)],
    ['a chunk one byte longer than the file', chunk('LIST', Buffer.from('INFOabcd'), 9)],
    ['half a chunk header', Buffer.from('LIST\x04\0', 'latin1')],
    ['a good chunk followed by loose bytes', Buffer.concat([chunk('LIST', Buffer.from('INFO')), Buffer.from('xyz')])],
    ['bytes that are no chunk name', chunk('\0\x01\x02\x03', Buffer.alloc(4))],
    ['a second audio chunk', chunk('data', Buffer.alloc(400))],
    ['a second format chunk', chunk('fmt ', wav.subarray(20, 36))],
  ])('%s: refused', (_name, tail) => {
    expect(problem(after(tail))).toBe('corrupted_audio');
  });
  it('what recorders really add is accepted: tags, cue points, padding', () => {
    for (const tail of [chunk('LIST', Buffer.from('INFOISFT\x04\0\0\0Lavf', 'latin1')), chunk('id3 ', Buffer.alloc(33, 1)), Buffer.concat([chunk('cue ', Buffer.alloc(28)), chunk('LIST', Buffer.from('adtl'))]), chunk('JUNK', Buffer.alloc(0))]) expect(problem(after(tail))).toBe('accepted');
  });
  it('fuzz: any tail is accepted or refused with a code, and accepted only if it splits into whole chunks', async () => {
    const whole = (t: Buffer) => {
      let at = 0;
      while (at + 8 <= t.length) at += 8 + t.readUInt32LE(at + 4) + (t.readUInt32LE(at + 4) % 2);
      return at === t.length || (at === t.length + 1 && t.length > 0);
    };
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 40 }), (bytes) => {
        const tail = Buffer.from(bytes);
        if (problem(after(tail)) === 'accepted') expect(whole(tail)).toBe(true);
      }),
      { numRuns: Number(process.env.CIE_FUZZ_RUNS ?? 500) },
    );
  });
});

describe('F02 a cut-off MP3 frame behind padding', () => {
  const mp3 = framesMp3(3_000);
  const cut = (padding: number, bytes: number) => Buffer.concat([mp3.subarray(0, 417 * 100), Buffer.alloc(padding), mp3.subarray(0, bytes)]);
  it.each([[1, 200], [64, 4], [300, 416], [2_000, 40], [16, 2], [16, 1]])('%s zero bytes, then %s bytes of a frame: refused', (padding, bytes) => {
    expect(problem(cut(padding, bytes))).toBe('corrupted_audio');
  });
  it('padding alone, padding before a whole frame, and tags that happen to contain 0xFF are accepted', () => {
    expect(problem(cut(300, 0))).toBe('accepted');
    expect(problem(cut(300, 417))).toBe('accepted');
    expect(problem(Buffer.concat([mp3, Buffer.from('APETAGEX'), Buffer.from([0xd0, 7, 0, 0, 0xff, 0xfb, 0x90, 0]), Buffer.from('a title')]))).toBe('accepted');
  });
});

describe('F03 duration limits that are not limits', () => {
  it.each<[string, unknown]>([
    ['NaN as the longest duration', { minDurationMs: 500, maxDurationMs: Number.NaN }],
    ['NaN as the shortest', { minDurationMs: Number.NaN, maxDurationMs: 10_000 }],
    ['no upper limit', { minDurationMs: 500, maxDurationMs: Number.POSITIVE_INFINITY }],
    ['a negative limit', { minDurationMs: -1, maxDurationMs: 10_000 }],
    ['the shortest above the longest', { minDurationMs: 10_000, maxDurationMs: 500 }],
    ['zero as the longest', { minDurationMs: 0, maxDurationMs: 0 }],
    ['a missing limit', { minDurationMs: 500 }],
    ['text', { minDurationMs: '500', maxDurationMs: '10000' }],
    ['limits that are only inherited', Object.create({ minDurationMs: 500, maxDurationMs: 10_000 })],
    ['null', null],
  ])('%s: refused as a mistake in the program, not blamed on the recording', (_name, limits) => {
    expect(() => inspectAudio(wav, null, limits as AudioLimits)).toThrow(RangeError);
  });
  it('sound limits work as before', () => {
    expect(problem(wav, { minDurationMs: 0, maxDurationMs: 2_000 })).toBe('accepted');
    expect(problem(wav, { minDurationMs: 0, maxDurationMs: 1_999 })).toBe('too_long');
    expect(problem(wav, { minDurationMs: 2_001, maxDurationMs: 5_000 })).toBe('too_short');
  });
});
