/**
 * Inspects audio before anything is stored for long or sent anywhere. The format is decided by the
 * bytes, never by the file name; a file that does not parse as MP3 or WAV is refused with a reason.
 */
export type AudioFormat = 'wav' | 'mp3';
export const AUDIO_EXTENSIONS: Record<string, AudioFormat> = { '.wav': 'wav', '.mp3': 'mp3' };

export type AudioProblem = 'empty_audio' | 'unsupported_format' | 'extension_mismatch' | 'corrupted_audio' | 'too_short' | 'too_long';

const MESSAGES: Record<AudioProblem, string> = {
  empty_audio: 'The file contains no audio.',
  unsupported_format: 'Only MP3 and WAV (PCM) audio is supported.',
  extension_mismatch: 'The file extension does not match its content.',
  corrupted_audio: 'The audio file is damaged or incomplete.',
  too_short: 'The recording is too short to contain a conversation.',
  too_long: 'The recording is longer than the limit.',
};

export class AudioError extends Error {
  constructor(readonly code: AudioProblem) {
    super(MESSAGES[code]);
    this.name = 'AudioError';
  }
}

export interface AudioInfo {
  format: AudioFormat;
  durationMs: number;
  channels: number;
  sampleRate: number;
}

export interface AudioLimits {
  minDurationMs: number;
  maxDurationMs: number;
}
export const DEFAULT_AUDIO_LIMITS: AudioLimits = { minDurationMs: 500, maxDurationMs: 2 * 3_600_000 };

/** From the first bytes. "ID3" and an MPEG frame header mean MP3; RIFF/WAVE means WAV. */
export function sniffFormat(head: Buffer): AudioFormat | null {
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WAVE') return 'wav';
  if (head.length >= 3 && head.toString('latin1', 0, 3) === 'ID3') return 'mp3';
  return head.length >= 4 && frameAt(head, 0) ? 'mp3' : null;
}

/**
 * Limits must limit (F03): every comparison with NaN is false, so a duration would pass any of them.
 * A mistake here is the program's, so it is a RangeError and not a reason to refuse the recording.
 */
export function assertAudioLimits(limits: AudioLimits): void {
  const read = (name: keyof AudioLimits): number => {
    const value: unknown = typeof limits === 'object' && limits !== null && Object.hasOwn(limits, name) ? limits[name] : undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new RangeError(`audio limit ${name} must be a finite number of milliseconds, zero or more`);
    return value;
  };
  const [min, max] = [read('minDurationMs'), read('maxDurationMs')];
  if (max === 0 || min > max) throw new RangeError('the longest duration must be above zero and not below the shortest');
}

export function inspectAudio(data: Buffer, fileName: string | null, limits: AudioLimits = DEFAULT_AUDIO_LIMITS): AudioInfo {
  assertAudioLimits(limits);
  if (data.length === 0) throw new AudioError('empty_audio');
  const format = sniffFormat(data);
  if (!format) throw new AudioError('unsupported_format');
  const ext = /\.[a-z0-9]{1,5}$/.exec((fileName ?? '').toLowerCase())?.[0];
  if (ext !== undefined && AUDIO_EXTENSIONS[ext] !== format) throw new AudioError(Object.hasOwn(AUDIO_EXTENSIONS, ext) ? 'extension_mismatch' : 'unsupported_format');
  const info = format === 'wav' ? wavInfo(data) : mp3Info(data);
  if (info.durationMs < limits.minDurationMs) throw new AudioError('too_short');
  if (info.durationMs > limits.maxDurationMs) throw new AudioError('too_long');
  return info;
}

// --- WAV --------------------------------------------------------------------------------------

interface WavLayout {
  channels: number;
  sampleRate: number;
  bits: number;
  float: boolean;
  blockAlign: number;
  dataStart: number;
  dataEnd: number;
}

/**
 * Finds the format and the audio, and refuses a file whose header contradicts itself or the file.
 * The declared sizes and rates decide the duration, the price and what a provider hears, so none is
 * taken on trust: the RIFF length must be the file's (N401), the byte rate must follow from the
 * sample rate (N402), and the audio must end with a complete sample (N403). Whatever follows the audio
 * must be whole chunks up to the end of the file, and there is one format and one audio chunk (F01).
 */
function wavLayout(b: Buffer): WavLayout {
  const riffEnd = 8 + b.readUInt32LE(4);
  // A RIFF chunk of odd length is followed by one padding byte that its length does not count.
  if (riffEnd !== b.length && riffEnd + (riffEnd % 2) !== b.length) throw new AudioError('corrupted_audio');
  let fmt: Omit<WavLayout, 'dataStart' | 'dataEnd'> | null = null;
  let layout: WavLayout | null = null;
  let at = 12;
  while (at < b.length) {
    if (at + 8 > b.length) throw new AudioError('corrupted_audio');
    const id = b.toString('latin1', at, at + 4);
    if (!/^[\x20-\x7e]{4}$/.test(id)) throw new AudioError('corrupted_audio');
    const size = b.readUInt32LE(at + 4);
    const start = at + 8;
    if (id === 'fmt ') {
      if (fmt) throw new AudioError('corrupted_audio');
      if (size < 16 || start + 16 > b.length) throw new AudioError('corrupted_audio');
      let tag = b.readUInt16LE(start);
      // WAVE_FORMAT_EXTENSIBLE keeps the real format in its sub-format GUID.
      if (tag === 0xfffe && size >= 40 && start + 26 <= b.length) tag = b.readUInt16LE(start + 24);
      const f = { channels: b.readUInt16LE(start + 2), sampleRate: b.readUInt32LE(start + 4), blockAlign: b.readUInt16LE(start + 12), bits: b.readUInt16LE(start + 14), float: tag === 3 };
      if (tag !== 1 && tag !== 3) throw new AudioError('unsupported_format');
      if (f.channels < 1 || f.channels > 8 || f.sampleRate < 4_000 || f.sampleRate > 192_000 || !(f.float ? [32] : [8, 16, 24, 32]).includes(f.bits) || f.blockAlign !== (f.channels * f.bits) / 8 || b.readUInt32LE(start + 8) !== f.sampleRate * f.blockAlign) throw new AudioError('corrupted_audio');
      fmt = f;
    } else if (id === 'data') {
      if (!fmt || layout) throw new AudioError('corrupted_audio');
      if (size === 0) throw new AudioError('empty_audio');
      if (start + size > b.length) throw new AudioError('corrupted_audio');
      if (size % fmt.blockAlign !== 0) throw new AudioError('corrupted_audio');
      layout = { ...fmt, dataStart: start, dataEnd: start + size };
    }
    // Declared longer than the file: an interrupted recording or upload.
    if (start + size > b.length) throw new AudioError('corrupted_audio');
    at = start + size + (size % 2);
  }
  if (!layout) throw new AudioError('corrupted_audio');
  return layout;
}

function wavInfo(b: Buffer): AudioInfo {
  const w = wavLayout(b);
  return { format: 'wav', channels: w.channels, sampleRate: w.sampleRate, durationMs: Math.round(((w.dataEnd - w.dataStart) / w.blockAlign / w.sampleRate) * 1000) };
}

function sampleAt(b: Buffer, at: number, w: WavLayout): number {
  if (w.float) return b.readFloatLE(at);
  if (w.bits === 8) return (b.readUInt8(at) - 128) / 128;
  if (w.bits === 16) return b.readInt16LE(at) / 32_768;
  if (w.bits === 24) return b.readIntLE(at, 3) / 8_388_608;
  return b.readInt32LE(at) / 2_147_483_648;
}

export interface VoiceSpan {
  channel: number;
  startMs: number;
  endMs: number;
}

/**
 * Where each channel of a WAV file is above the noise floor, in 20 ms frames, with gaps shorter
 * than 300 ms bridged and blips shorter than 100 ms ignored. Channels are independent, so two
 * people talking at once give two spans that overlap.
 */
export function voiceActivity(b: Buffer, threshold = 0.01): VoiceSpan[] {
  const w = wavLayout(b);
  const frame = Math.max(1, Math.round(w.sampleRate * 0.02));
  const total = Math.floor((w.dataEnd - w.dataStart) / w.blockAlign);
  const spans: VoiceSpan[] = [];
  for (let channel = 0; channel < w.channels; channel++) {
    let open: VoiceSpan | null = null;
    const close = () => {
      if (open && open.endMs - open.startMs >= 100) spans.push(open);
      open = null;
    };
    for (let f = 0; f * frame < total; f++) {
      let energy = 0;
      const n = Math.min(frame, total - f * frame);
      for (let i = 0; i < n; i++) {
        const v = sampleAt(b, w.dataStart + (f * frame + i) * w.blockAlign + (channel * w.bits) / 8, w);
        // A NaN or infinite float sample is damage, not loud speech.
        if (Number.isFinite(v)) energy += v * v;
      }
      const startMs = Math.round(((f * frame) / w.sampleRate) * 1000);
      const endMs = Math.round(((f * frame + n) / w.sampleRate) * 1000);
      if (Math.sqrt(energy / n) >= threshold) {
        const current = open;
        if (current && startMs - current.endMs < 300) current.endMs = endMs;
        else {
          close();
          open = { channel, startMs, endMs };
        }
      }
    }
    close();
  }
  return spans.sort((a, c) => a.startMs - c.startMs || a.channel - c.channel);
}

// --- MP3 --------------------------------------------------------------------------------------

const BITRATES: Record<string, readonly number[]> = {
  v1l3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  v1l2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  v2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const RATES = [44_100, 48_000, 32_000];

interface Frame {
  bytes: number;
  samples: number;
  sampleRate: number;
  channels: number;
}

/** An MPEG audio frame header (layers II and III) at `at`, or null. */
function frameAt(b: Buffer, at: number): Frame | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1]! & 0xe0) !== 0xe0) return null;
  const version = (b[at + 1]! >> 3) & 3;
  const layer = (b[at + 1]! >> 1) & 3;
  const bitrateIndex = b[at + 2]! >> 4;
  const rateIndex = (b[at + 2]! >> 2) & 3;
  if (version === 1 || (layer !== 1 && layer !== 2) || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const v1 = version === 3;
  const l3 = layer === 1;
  const bitrate = BITRATES[v1 ? (l3 ? 'v1l3' : 'v1l2') : 'v2']![bitrateIndex]! * 1_000;
  const sampleRate = RATES[rateIndex]! / (v1 ? 1 : version === 2 ? 2 : 4);
  const samples = l3 && !v1 ? 576 : 1_152;
  const bytes = Math.floor((samples / 8) * (bitrate / sampleRate)) + ((b[at + 2]! >> 1) & 1);
  return { bytes, samples, sampleRate, channels: b[at + 3]! >> 6 === 3 ? 1 : 2 };
}

function mp3Info(b: Buffer): AudioInfo {
  let at = 0;
  if (b.toString('latin1', 0, 3) === 'ID3') {
    if (b.length < 10 || [6, 7, 8, 9].some((i) => b[i]! & 0x80)) throw new AudioError('corrupted_audio');
    at = 10 + ((b[6]! << 21) | (b[7]! << 14) | (b[8]! << 7) | b[9]!) + (b[5]! & 0x10 ? 10 : 0);
  }
  let end = b.length;
  if (end >= 128 && b.toString('latin1', end - 128, end - 125) === 'TAG') end -= 128;
  let frames = 0;
  let samples = 0;
  let lost = 0;
  let first: Frame | null = null;
  /** Nothing but zero padding since the last frame, so a frame header here is a frame and not a tag's bytes. */
  let expected = true;
  while (at + 4 <= end) {
    const f = frameAt(b, at);
    // The same rate as the first frame: random bytes that happen to look like a header rarely match.
    if (f && (!first || f.sampleRate === first.sampleRate) && at + f.bytes <= end) {
      first ??= f;
      frames++;
      samples += f.samples;
      at += f.bytes;
      expected = true;
    } else {
      // A frame that starts right after the last one, or after padding (F02), and does not fit: the end of
      // the call is missing (N404).
      if (f && first && expected) throw new AudioError('corrupted_audio');
      if (b[at] !== 0) expected = false;
      at++;
      lost++;
    }
  }
  if (!first || frames < 3) throw new AudioError(end - at < 4 && frames === 0 && lost === 0 ? 'empty_audio' : 'corrupted_audio');
  // Too few bytes left for a whole frame header, but they start one.
  while (at < end && b[at] === 0) at++;
  if (expected && at < end && b[at] === 0xff && (at + 1 >= end || (b[at + 1]! & 0xe0) === 0xe0)) throw new AudioError('corrupted_audio');
  // A little padding between frames is normal; a file that is mostly not frames is not.
  if (lost > (end - 0) * 0.1) throw new AudioError('corrupted_audio');
  return { format: 'mp3', channels: first.channels, sampleRate: first.sampleRate, durationMs: Math.round((samples / first.sampleRate) * 1000) };
}
