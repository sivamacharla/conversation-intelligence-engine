import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TranscriptionError} from '../src';
import { AudioError, framesMp3, HttpTranscription, inspectAudio, MockTranscription, toneWav, transcriptionConfigFromEnv, voiceActivity, type AudioProblem } from '../src';

const call = toneWav({ durationMs: 6_000, tones: [{ channel: 0, startMs: 0, endMs: 1_500 }, { channel: 1, startMs: 2_000, endMs: 3_500 }, { channel: 0, startMs: 4_000, endMs: 5_500 }] });
const problem = (fn: () => unknown): AudioProblem | 'accepted' => {
  try {
    fn();
    return 'accepted';
  } catch (e) {
    if (e instanceof AudioError) return e.code;
    throw e;
  }
};
const run = (audio: Buffer, p = new MockTranscription(), signal?: AbortSignal) => p.transcribe({ audio, info: inspectAudio(audio, null), timeoutMs: 1_000, signal });

describe('inspecting files', () => {
  it('reads duration, channels and rate from the content', () => {
    expect(inspectAudio(call, 'call.wav')).toEqual({ format: 'wav', channels: 2, sampleRate: 8_000, durationMs: 6_000 });
    for (const id3 of [false, true]) {
      const info = inspectAudio(framesMp3(10_000, 1, id3), 'call.MP3');
      expect(info).toMatchObject({ format: 'mp3', channels: 2, sampleRate: 44_100 });
      expect(Math.abs(info.durationMs - 10_000)).toBeLessThan(50);
    }
  });
  it.each<[string, AudioProblem, () => unknown]>([
    ['an empty file', 'empty_audio', () => inspectAudio(Buffer.alloc(0), 'a.wav')],
    ['a WAV with no samples', 'empty_audio', () => inspectAudio(toneWav({ durationMs: 0, tones: [] }), 'a.wav')],
    ['text named .mp3', 'unsupported_format', () => inspectAudio(Buffer.from('hello, this is not audio'), 'a.mp3')],
    ['another audio format', 'unsupported_format', () => inspectAudio(Buffer.from('OggS\0\0\0\0\0\0\0\0\0\0'), 'a.ogg')],
    ['a WAV named .mp3', 'extension_mismatch', () => inspectAudio(call, 'a.mp3')],
    ['an MP3 named .wav', 'extension_mismatch', () => inspectAudio(framesMp3(2_000), 'a.wav')],
    ['a WAV named .exe', 'unsupported_format', () => inspectAudio(call, 'a.exe')],
    ['a WAV cut off mid-upload', 'corrupted_audio', () => inspectAudio(call.subarray(0, 20_000), 'a.wav')],
    ['a WAV without a data chunk', 'corrupted_audio', () => inspectAudio(call.subarray(0, 36), 'a.wav')],
    ['an MP3 that is mostly garbage', 'corrupted_audio', () => inspectAudio(Buffer.concat([framesMp3(1_000), Buffer.alloc(200_000, 7)]), 'a.mp3')],
    ['an ID3 tag and nothing else', 'corrupted_audio', () => inspectAudio(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 0)]), 'a.mp3')],
    ['a click', 'too_short', () => inspectAudio(toneWav({ durationMs: 100, tones: [] }), 'a.wav')],
    ['a day-long recording', 'too_long', () => inspectAudio(call, 'a.wav', { minDurationMs: 1, maxDurationMs: 5_000 })],
  ])('refuses %s', (_name, code, fn) => {
    expect(problem(fn)).toBe(code);
  });
  it('a compressed WAV is refused rather than misread', () => {
    const adpcm = Buffer.from(call);
    adpcm.writeUInt16LE(2, 20);
    expect(problem(() => inspectAudio(adpcm, 'a.wav'))).toBe('unsupported_format');
  });
  it('fuzz: any bytes, and any damage to a valid file, are accepted or refused with a code, never a crash', async () => {
    const mp3 = framesMp3(1_000);
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 400 }), fc.nat(), fc.nat(), fc.boolean(), (bytes, at, cut, wav) => {
        problem(() => inspectAudio(Buffer.from(bytes), null));
        const damaged = Buffer.from(wav ? call.subarray(0, 4_000) : mp3);
        Buffer.from(bytes.slice(0, 8)).copy(damaged, at % (wav ? 60 : damaged.length));
        const file = damaged.subarray(0, 4 + (cut % damaged.length));
        if (problem(() => inspectAudio(file, null)) === 'accepted' && wav) voiceActivity(file);
      }),
      { numRuns: Number(process.env.CIE_FUZZ_RUNS ?? 500) },
    );
  });
});

describe('mock transcription', () => {
  it('is deterministic, with real timings, one speaker per channel', async () => {
    const [a, b] = await Promise.all([run(call), run(call)]);
    expect(a).toEqual(b);
    expect(a.turns.map((t) => [t.speaker, t.startMs, t.endMs, t.overlaps])).toEqual([['Agent', 0, 1_500, false], ['Customer', 2_000, 3_500, false], ['Agent', 4_000, 5_500, false]]);
  });
  it('represents overlapping speech as overlapping turns', async () => {
    const both = toneWav({ durationMs: 4_000, tones: [{ channel: 0, startMs: 0, endMs: 2_500 }, { channel: 1, startMs: 2_000, endMs: 3_800 }] });
    expect((await run(both)).turns.map((t) => [t.speaker, t.overlaps])).toEqual([['Agent', true], ['Customer', true]]);
  });
  it('one channel: speakers are numbered, never given a role that nobody can know', async () => {
    const mono = toneWav({ durationMs: 4_000, channels: 1, tones: [{ channel: 0, startMs: 0, endMs: 1_000 }, { channel: 0, startMs: 2_000, endMs: 3_000 }] });
    expect((await run(mono)).turns.map((t) => t.speaker)).toEqual(['Speaker 1', 'Speaker 2']);
    const mp3 = await run(framesMp3(9_000));
    expect(new Set(mp3.turns.map((t) => t.speaker))).toEqual(new Set(['Speaker 1', 'Speaker 2']));
    expect(mp3.turns.every((t) => t.confidence === null && t.endMs <= mp3.durationMs)).toBe(true);
  });
  it('silence and hum below the noise floor are "no speech", not an empty transcript', async () => {
    await expect(run(toneWav({ durationMs: 3_000, tones: [] }))).rejects.toMatchObject({ kind: 'no_speech', retryable: false });
    await expect(run(toneWav({ durationMs: 3_000, tones: [{ channel: 0, startMs: 0, endMs: 3_000 }], amplitude: 0.005 }))).rejects.toMatchObject({ kind: 'no_speech' });
  });
  it('stops at once when cancelled', async () => {
    const c = new AbortController();
    const p = run(call, new MockTranscription({ delayMs: 10_000 }), c.signal);
    c.abort();
    await expect(p).rejects.toMatchObject({ kind: 'aborted' });
  });
});

describe('paid provider (against a local fake server)', () => {
  const seen: Array<{ auth: string | undefined; body: string }> = [];
  let reply: { status: number; body: string } = { status: 200, body: '' };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body: Buffer.concat(chunks).toString('latin1') });
      res.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.body);
    });
  });
  let provider: HttpTranscription;
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    provider = new HttpTranscription({ apiKey: 'test-key', model: 'm', pricePerMinuteUsd: 0.01, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  });
  afterAll(() => new Promise((r) => server.close(r)));
  const send = () => provider.transcribe({ audio: call, info: inspectAudio(call, null), timeoutMs: 2_000 });

  it('maps segments, computes overlap itself, and never invents a role or a confidence', async () => {
    reply = { status: 200, body: JSON.stringify({ language: 'english', segments: [{ start: 0, end: 2, text: ' Hello. ', avg_logprob: -0.1 }, { start: 1.5, end: 3, text: 'Hi.', speaker: 'B' }] }) };
    const t = await send();
    expect(t.turns).toEqual([{ speaker: 'Speaker 1', startMs: 0, endMs: 2_000, text: 'Hello.', confidence: Math.exp(-0.1), overlaps: true }, { speaker: 'B', startMs: 1_500, endMs: 3_000, text: 'Hi.', confidence: null, overlaps: true }]);
    expect(seen.at(-1)!.auth).toBe('Bearer test-key');
    expect(seen.at(-1)!.body).toContain('filename="audio.wav"');
  });
  it.each([[401, 'auth', false], [429, 'rate_limited', true], [503, 'unavailable', true], [400, 'rejected', false]] as const)('HTTP %s is %s', async (status, kind, retryable) => {
    reply = { status, body: '{"error":"secret detail about the audio"}' };
    const error = await send().catch((e: unknown) => e as TranscriptionError);
    expect(error).toMatchObject({ kind, retryable });
    expect(String((error as Error).message)).not.toContain('secret');
  });
  it('an answer outside the recording, backwards or malformed is refused', async () => {
    for (const segments of [[{ start: 100, end: 101, text: 'x' }], [{ start: 3, end: 1, text: 'x' }], 'no']) {
      reply = { status: 200, body: JSON.stringify({ segments }) };
      await expect(send()).rejects.toMatchObject({ kind: 'invalid_output' });
    }
    reply = { status: 200, body: JSON.stringify({ segments: [] }) };
    await expect(send()).rejects.toMatchObject({ kind: 'no_speech' });
  });
  it('is never used unless it is chosen and complete, price included', () => {
    expect(transcriptionConfigFromEnv({ TRANSCRIPTION_API_KEY: 'k', TRANSCRIPTION_MODEL: 'm' })).toEqual({ provider: 'mock' });
    expect(() => transcriptionConfigFromEnv({ TRANSCRIPTION_PROVIDER: 'openai', TRANSCRIPTION_API_KEY: 'k', TRANSCRIPTION_MODEL: 'm' })).toThrow('TRANSCRIPTION_PRICE_PER_MINUTE_USD');
    // Compose passes unset variables as empty strings; an empty price must not become a price of 0.
    for (const empty of ['', '  ']) expect(() => transcriptionConfigFromEnv({ TRANSCRIPTION_PROVIDER: 'openai', TRANSCRIPTION_API_KEY: 'k', TRANSCRIPTION_MODEL: 'm', TRANSCRIPTION_PRICE_PER_MINUTE_USD: empty })).toThrow('TRANSCRIPTION_PRICE_PER_MINUTE_USD');
    expect(transcriptionConfigFromEnv({ TRANSCRIPTION_PROVIDER: '', TRANSCRIPTION_API_KEY: '', TRANSCRIPTION_MODEL: '', TRANSCRIPTION_BASE_URL: '' })).toEqual({ provider: 'mock' });
    expect(() => new HttpTranscription({ apiKey: 'k', model: 'm', pricePerMinuteUsd: Number.NaN })).toThrow(/price/i);
  });
});
