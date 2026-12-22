import { z } from 'zod';
import { Instant } from './common';

/** What the uploader knows about a recording. Everything is optional except when the call took place. */
export const AudioMetadata = z
  .object({
    startedAt: Instant,
    externalId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).optional(),
    product: z.string().trim().min(1).max(64).optional(),
    region: z.string().trim().min(1).max(64).optional(),
    team: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type AudioMetadata = z.infer<typeof AudioMetadata>;

export const AUDIO_JOB_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export const AudioJobDto = z.object({
  id: z.string(),
  status: z.enum(AUDIO_JOB_STATUSES),
  fileName: z.string().nullable(),
  format: z.enum(['wav', 'mp3']),
  byteSize: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative().nullable(),
  /** The transcription provider and model that ran, once one has. "mock" is a deterministic stand-in. */
  provider: z.string().nullable(),
  model: z.string().nullable(),
  conversationId: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  cancelRequested: z.boolean(),
  errorCode: z.string().nullable(),
  createdAt: Instant,
  finishedAt: Instant.nullable(),
});
export type AudioJobDto = z.infer<typeof AudioJobDto>;
