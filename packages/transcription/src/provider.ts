import { z } from 'zod';
import type { AudioInfo } from './audio';

/** One stretch of speech by one speaker. Turns may overlap in time when people talk at once. */
export interface Turn {
  /** Role when the provider can tell (separate channels), otherwise a stable label such as "Speaker 1". */
  speaker: string;
  startMs: number;
  endMs: number;
  text: string;
  /** 0-1 as reported by the provider; null when it reports none. Never invented. */
  confidence: number | null;
  /** Another speaker talks during this turn. */
  overlaps: boolean;
}

export interface Transcription {
  provider: string;
  model: string;
  language: string | null;
  durationMs: number;
  turns: Turn[];
}

export interface TranscribeRequest {
  audio: Buffer;
  info: AudioInfo;
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface TranscriptionProvider {
  readonly name: string;
  readonly model: string;
  /** USD for one minute, or null for a provider that costs nothing. A paid provider without a price cannot be created. */
  readonly pricePerMinuteUsd: number | null;
  transcribe(request: TranscribeRequest): Promise<Transcription>;
}

export type TranscriptionFailure = 'no_speech' | 'invalid_output' | 'timeout' | 'aborted' | 'rate_limited' | 'auth' | 'unavailable' | 'rejected';
const RETRYABLE: ReadonlySet<TranscriptionFailure> = new Set(['timeout', 'rate_limited', 'unavailable', 'invalid_output']);

/** Carries a fixed code only: provider messages can quote the audio's content. */
export class TranscriptionError extends Error {
  constructor(readonly kind: TranscriptionFailure) {
    super(`transcription failed: ${kind}`);
    this.name = 'TranscriptionError';
  }
  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

const TurnSchema = z.object({ speaker: z.string().min(1).max(32), startMs: z.number().int().nonnegative(), endMs: z.number().int().nonnegative(), text: z.string().trim().min(1).max(20_000), confidence: z.number().min(0).max(1).nullable() });

/**
 * Checks and tidies what a provider returned: turns inside the recording, in time order, end not
 * before start, well-formed text, and `overlaps` computed here from the times rather than trusted.
 */
export function finishTurns(raw: ReadonlyArray<Omit<Turn, 'overlaps'>>, durationMs: number): Turn[] {
  const turns = raw
    .filter((t) => t.text.trim() !== '')
    .map((t) => {
      const parsed = TurnSchema.safeParse({ ...t, text: t.text.toWellFormed(), startMs: Math.round(t.startMs), endMs: Math.min(Math.round(t.endMs), durationMs) });
      if (!parsed.success || parsed.data.endMs < parsed.data.startMs || parsed.data.startMs > durationMs) throw new TranscriptionError('invalid_output');
      return parsed.data;
    })
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (!turns.length) throw new TranscriptionError('no_speech');
  return turns.map((t, i) => ({ ...t, overlaps: turns.some((o, j) => i !== j && o.speaker !== t.speaker && o.startMs < t.endMs && t.startMs < o.endMs) }));
}
