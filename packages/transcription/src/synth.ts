/** Makes small WAV and MP3 files for tests, demos and benchmarks. Tones, not speech. */
export interface Tone {
  channel: number;
  startMs: number;
  endMs: number;
}

export function toneWav(options: { durationMs: number; channels?: number; sampleRate?: number; tones: Tone[]; amplitude?: number }): Buffer {
  const { durationMs, channels = 2, sampleRate = 8_000, tones, amplitude = 0.3 } = options;
  const frames = Math.round((durationMs / 1000) * sampleRate);
  const data = Buffer.alloc(frames * channels * 2);
  for (const t of tones) {
    for (let i = Math.round((t.startMs / 1000) * sampleRate); i < Math.min(frames, Math.round((t.endMs / 1000) * sampleRate)); i++) {
      data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * (300 + 150 * t.channel) * i) / sampleRate) * amplitude * 32_767), (i * channels + t.channel) * 2);
    }
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** Valid MPEG-1 layer III frames (128 kbit/s, 44.1 kHz, stereo) with silent payloads. */
export function framesMp3(durationMs: number, seed = 0, id3 = false): Buffer {
  const frame = Buffer.alloc(417);
  Buffer.from([0xff, 0xfb, 0x90, 0x00]).copy(frame);
  frame.writeUInt32LE(seed >>> 0, 40);
  const n = Math.ceil((durationMs / 1000) * (44_100 / 1_152));
  const tag = id3 ? Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 20]), Buffer.alloc(20)]) : Buffer.alloc(0);
  return Buffer.concat([tag, ...Array.from({ length: n }, () => frame)]);
}
