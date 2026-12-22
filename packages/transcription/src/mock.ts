import { createHash } from 'node:crypto';
import { voiceActivity } from './audio';
import { finishTurns, TranscriptionError, type TranscribeRequest, type Transcription, type TranscriptionFailure, type TranscriptionProvider, type Turn } from './provider';

/** Synthetic calls. Every name and number is fictional; the phone number is there to prove it gets masked. */
const SCRIPTS: ReadonlyArray<ReadonlyArray<readonly ['Agent' | 'Customer', string]>> = [
  [
    ['Agent', 'Thanks for calling. How can I help?'],
    ['Customer', 'I was charged twice for my mobile plan this month.'],
    ['Agent', 'I can see the duplicate charge. What number can I reach you on?'],
    ['Customer', 'You can call me at 415-555-0134.'],
    ['Agent', 'Thank you. I have refunded the duplicate charge.'],
    ['Customer', 'Great, thanks for sorting it out.'],
  ],
  [
    ['Agent', 'Hello, what can I do for you today?'],
    ['Customer', 'My home internet has been down since this morning.'],
    ['Agent', 'I am sorry about that. I see an outage in your area.'],
    ['Customer', 'I work from home and I need it fixed today.'],
    ['Agent', 'I have escalated it to our network team.'],
    ['Customer', 'It is still not working.'],
  ],
];

/**
 * Deterministic stand-in for speech recognition. It does not understand audio: for WAV it finds
 * where each channel has sound and lays a fixed synthetic script over those spans; for MP3, which
 * it cannot decode, it spreads the script over the duration. The same file always gives the same
 * transcript. It exercises jobs, timing, overlap, redaction and storage, not recognition quality.
 */
export class MockTranscription implements TranscriptionProvider {
  readonly name = 'mock';
  readonly model = 'mock-transcript-v1';
  readonly pricePerMinuteUsd = null;
  /** `fail` lets tests make chosen calls fail; `delayMs` simulates a slow service. */
  constructor(private readonly options: { fail?: (call: number) => TranscriptionFailure | null; delayMs?: number } = {}) {}
  private calls = 0;

  async transcribe({ audio, info, signal }: TranscribeRequest): Promise<Transcription> {
    this.calls++;
    if (signal?.aborted) throw new TranscriptionError('aborted');
    if (this.options.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(new TranscriptionError('aborted'));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, this.options.delayMs);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    const failure = this.options.fail?.(this.calls);
    if (failure) throw new TranscriptionError(failure);
    const script = SCRIPTS[createHash('sha256').update(audio).digest()[0]! % SCRIPTS.length]!;
    return { provider: this.name, model: this.model, language: 'en', durationMs: info.durationMs, turns: finishTurns(info.format === 'wav' ? this.fromChannels(audio, info.channels, script) : this.spread(info.durationMs, script), info.durationMs) };
  }

  private fromChannels(audio: Buffer, channels: number, script: (typeof SCRIPTS)[number]): Array<Omit<Turn, 'overlaps'>> {
    const spoken = { Agent: 0, Customer: 0 };
    const lines = { Agent: script.filter(([w]) => w === 'Agent'), Customer: script.filter(([w]) => w === 'Customer') };
    return voiceActivity(audio).map((span, i) => {
      // Two channels: one per person, as contact-centre recordings are made. One channel: who spoke
      // cannot be known, so speakers are only numbered.
      const who = channels >= 2 ? (span.channel === 0 ? 'Agent' : 'Customer') : i % 2 ? 'Customer' : 'Agent';
      const line = lines[who][spoken[who]++ % lines[who].length]![1];
      return { speaker: channels >= 2 ? who : `Speaker ${who === 'Agent' ? 1 : 2}`, startMs: span.startMs, endMs: span.endMs, text: line, confidence: 0.9 };
    });
  }

  private spread(durationMs: number, script: (typeof SCRIPTS)[number]): Array<Omit<Turn, 'overlaps'>> {
    const step = durationMs / script.length;
    return script.map(([who, text], i) => ({ speaker: `Speaker ${who === 'Agent' ? 1 : 2}`, startMs: Math.floor(i * step), endMs: Math.floor((i + 0.9) * step), text, confidence: null }));
  }
}
