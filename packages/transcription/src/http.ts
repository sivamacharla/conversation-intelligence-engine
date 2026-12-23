import { readJson, ResponseTooLargeError, setVariables } from '@cie/contracts';
import { z } from 'zod';
import { finishTurns, TranscriptionError, type TranscribeRequest, type Transcription, type TranscriptionProvider } from './provider';

/** More turns than any call within the length limit has. */
export const MAX_TURNS = 20_000;
/** A long call with word details is a few megabytes. */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

const Response = z.object({
  language: z.string().max(64).nullish(),
  segments: z.array(z.object({ start: z.number().nonnegative(), end: z.number().nonnegative(), text: z.string(), speaker: z.string().max(32).nullish(), avg_logprob: z.number().nullish() })).max(MAX_TURNS),
});

export interface HttpTranscriptionConfig {
  apiKey: string;
  model: string;
  pricePerMinuteUsd: number;
  baseUrl?: string;
}

/**
 * Speech-to-text over an OpenAI-compatible `/v1/audio/transcriptions` endpoint (verbose_json).
 * Opt-in and paid: it exists only when TRANSCRIPTION_PROVIDER=openai is set with a key, a model and a
 * price. Not verified against a live service in this repository; tested against a local fake server.
 */
export class HttpTranscription implements TranscriptionProvider {
  readonly name = 'openai';
  readonly model: string;
  readonly pricePerMinuteUsd: number;
  private readonly baseUrl: string;

  constructor(private readonly config: HttpTranscriptionConfig) {
    if (!Number.isFinite(config.pricePerMinuteUsd) || config.pricePerMinuteUsd < 0) throw new Error('A price per minute is required for paid transcription.');
    this.model = config.model;
    this.pricePerMinuteUsd = config.pricePerMinuteUsd;
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com').replace(/\/+$/, '');
  }

  async transcribe({ audio, info, signal, timeoutMs }: TranscribeRequest): Promise<Transcription> {
    if (signal?.aborted) throw new TranscriptionError('aborted');
    const form = new FormData();
    // A fixed name: the original file name can hold a customer's name or number.
    form.set('file', new Blob([new Uint8Array(audio)], { type: info.format === 'wav' ? 'audio/wav' : 'audio/mpeg' }), `audio.${info.format}`);
    form.set('model', this.model);
    form.set('response_format', 'verbose_json');
    const timeout = AbortSignal.timeout(timeoutMs);
    let status: number;
    let body: unknown;
    try {
      const res = await fetch(`${this.baseUrl}/v1/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${this.config.apiKey}` }, body: form, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      status = res.status;
      body = res.ok ? await readJson(res, MAX_RESPONSE_BYTES) : null;
      if (!res.ok) await res.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (signal?.aborted) throw new TranscriptionError('aborted');
      if (timeout.aborted) throw new TranscriptionError('timeout');
      throw new TranscriptionError(error instanceof SyntaxError || error instanceof ResponseTooLargeError ? 'invalid_output' : 'unavailable');
    }
    if (status === 401 || status === 403) throw new TranscriptionError('auth');
    if (status === 429) throw new TranscriptionError('rate_limited');
    if (status >= 500) throw new TranscriptionError('unavailable');
    if (status >= 400) throw new TranscriptionError('rejected');
    const parsed = Response.safeParse(body);
    if (!parsed.success) throw new TranscriptionError('invalid_output');
    const turns = parsed.data.segments.map((s) => ({
      // Without diarization nobody knows who spoke, and saying "Agent" would be a guess.
      speaker: s.speaker?.trim() || 'Speaker 1',
      startMs: s.start * 1000,
      endMs: s.end * 1000,
      text: s.text,
      confidence: typeof s.avg_logprob === 'number' && s.avg_logprob <= 0 ? Math.exp(s.avg_logprob) : null,
    }));
    return { provider: this.name, model: this.model, language: parsed.data.language ?? null, durationMs: info.durationMs, turns: finishTurns(turns, info.durationMs) };
  }
}

const Env = z.object({
  TRANSCRIPTION_PROVIDER: z.enum(['mock', 'openai']).default('mock'),
  TRANSCRIPTION_API_KEY: z.string().min(1).optional(),
  TRANSCRIPTION_MODEL: z.string().min(1).max(128).optional(),
  TRANSCRIPTION_BASE_URL: z.url().optional(),
  TRANSCRIPTION_PRICE_PER_MINUTE_USD: z.coerce.number().min(0).max(100).optional(),
});
export type TranscriptionConfig = { provider: 'mock' } | ({ provider: 'openai' } & HttpTranscriptionConfig);

/** Mock unless a real provider is chosen and completely configured. A missing setting is named, never its value. */
export function transcriptionConfigFromEnv(env: NodeJS.ProcessEnv = process.env): TranscriptionConfig {
  const e = Env.parse(setVariables(env));
  if (e.TRANSCRIPTION_PROVIDER === 'mock') return { provider: 'mock' };
  const missing = (['TRANSCRIPTION_API_KEY', 'TRANSCRIPTION_MODEL', 'TRANSCRIPTION_PRICE_PER_MINUTE_USD'] as const).filter((k) => e[k] === undefined);
  if (missing.length) throw new Error(`TRANSCRIPTION_PROVIDER=openai needs ${missing.join(' and ')}`);
  return { provider: 'openai', apiKey: e.TRANSCRIPTION_API_KEY!, model: e.TRANSCRIPTION_MODEL!, pricePerMinuteUsd: e.TRANSCRIPTION_PRICE_PER_MINUTE_USD!, ...(e.TRANSCRIPTION_BASE_URL ? { baseUrl: e.TRANSCRIPTION_BASE_URL } : {}) };
}
