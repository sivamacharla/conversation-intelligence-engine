import { createHash } from 'node:crypto';
import type { RejectionCode } from '@cie/contracts';
import type { IngestionLimits } from './limits';
import { mergeCounts, redactText, type RedactionCounts } from './redact';
import { buildSegments } from './segment';
import { normalizeSpeaker } from './speakers';
import { collapseWhitespace, normalizeText } from './text';
import { normalizeTimestamp } from './timestamps';
import { parseTranscriptText, type RawTurn } from './transcript';
import type { NormalizedConversation, RawRecord, RowRejection } from './types';

export type RecordResult = { ok: true; value: NormalizedConversation } | { ok: false; rejection: RowRejection };

const EXTERNAL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const METADATA = /^[\p{L}\p{N}][\p{L}\p{N} _&/().,'+-]{0,63}$/u;
const METADATA_FIELDS = ['product', 'region', 'team', 'channel'] as const;

class RowError extends Error {
  constructor(
    readonly code: RejectionCode,
    readonly field: string | null,
    message: string,
  ) {
    super(message);
  }
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function optionalString(fields: Record<string, unknown>, name: string): string | null {
  const value = fields[name];
  if (isBlank(value)) return null;
  if (typeof value !== 'string') throw new RowError('invalid_field', name, `${name} must be a string`);
  return value.trim();
}

function optionalMs(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 86_400_000) {
    throw new RowError('invalid_field', field, `${field} must be a whole number of milliseconds (0 to 24h)`);
  }
  return value;
}

function readExternalId(fields: Record<string, unknown>): string {
  const raw = fields.external_id;
  if (isBlank(raw)) throw new RowError('missing_field', 'external_id', 'external_id is required');
  const value = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : raw;
  if (typeof value !== 'string' || !EXTERNAL_ID.test(value.trim())) {
    throw new RowError(
      'invalid_external_id',
      'external_id',
      'external_id must be 1-128 characters: letters, digits, and . _ : - (starting with a letter or digit)',
    );
  }
  return value.trim();
}

function readMetadata(
  fields: Record<string, unknown>,
  name: string,
): { raw: string | null; stored: string | null; counts: RedactionCounts } {
  const value = optionalString(fields, name);
  if (value === null) return { raw: null, stored: null, counts: {} };
  const collapsed = collapseWhitespace(value);
  if (!METADATA.test(collapsed)) {
    throw new RowError('invalid_field', name, `${name} must be 1-64 letters, digits, spaces or simple punctuation`);
  }
  // Masks in metadata count towards the conversation's (and batch's) redaction counts (D14).
  const redacted = redactText(collapsed);
  return { raw: collapsed, stored: redacted.text, counts: redacted.counts };
}

/** Timestamps inside one conversation must never go backwards (PD4); equal values are allowed. */
function assertForward(turns: readonly RawTurn[], field: (i: number) => string): void {
  let previous = -1;
  turns.forEach((turn, i) => {
    if (turn.startMs === null) return;
    if (turn.startMs < previous) {
      throw new RowError('invalid_field', field(i), 'timestamps must not go backwards; fix the order or remove the timestamp');
    }
    previous = turn.startMs;
  });
}

function readTurns(fields: Record<string, unknown>, limits: IngestionLimits): RawTurn[] {
  const hasTranscript = !isBlank(fields.transcript);
  const hasSegments = fields.segments !== undefined && fields.segments !== null;
  if (hasTranscript && hasSegments) {
    throw new RowError('ambiguous_transcript', 'transcript', 'provide either transcript or segments, not both');
  }
  if (!hasTranscript && !hasSegments) {
    throw new RowError('missing_field', 'transcript', 'transcript (or segments) is required');
  }
  if (hasTranscript) {
    const transcript = fields.transcript;
    if (typeof transcript !== 'string') throw new RowError('invalid_field', 'transcript', 'transcript must be a string');
    if (transcript.length > limits.maxTranscriptChars) {
      throw new RowError('transcript_too_long', 'transcript', `transcript exceeds ${limits.maxTranscriptChars} characters`);
    }
    const turns = parseTranscriptText(transcript);
    if (turns.some((t) => t.invalidTimestamp)) {
      throw new RowError(
        'invalid_field',
        'transcript',
        'transcript has a [mm:ss] or [h:mm:ss] timestamp that is not a valid time (seconds and minutes 0-59, at most 24 h)',
      );
    }
    assertForward(turns, () => 'transcript');
    return turns;
  }
  const segments = fields.segments;
  if (!Array.isArray(segments)) throw new RowError('invalid_field', 'segments', 'segments must be an array');
  if (segments.length > limits.maxSegments) {
    throw new RowError('too_many_segments', 'segments', `segments exceeds ${limits.maxSegments} entries`);
  }
  let total = 0;
  const turns = segments.map((item: unknown, i): RawTurn => {
    const field = `segments[${i}]`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new RowError('invalid_field', field, `${field} must be an object`);
    }
    const seg = item as Record<string, unknown>;
    if (typeof seg.text !== 'string') throw new RowError('invalid_field', `${field}.text`, `${field}.text must be a string`);
    total += seg.text.length;
    if (total > limits.maxTranscriptChars) {
      throw new RowError('transcript_too_long', 'segments', `segments exceed ${limits.maxTranscriptChars} characters in total`);
    }
    const speaker = seg.speaker ?? seg.role;
    if (speaker !== undefined && speaker !== null && typeof speaker !== 'string') {
      throw new RowError('invalid_field', `${field}.speaker`, `${field}.speaker must be a string`);
    }
    const startMs = optionalMs(seg.start_ms, `${field}.start_ms`);
    const endMs = optionalMs(seg.end_ms, `${field}.end_ms`);
    if (startMs !== null && endMs !== null && endMs < startMs) {
      throw new RowError('invalid_field', `${field}.end_ms`, `${field}.end_ms must not be before start_ms`);
    }
    return { speakerLabel: typeof speaker === 'string' ? speaker : null, text: seg.text, startMs, endMs };
  });
  assertForward(turns, (i) => `segments[${i}].start_ms`);
  return turns;
}

function hashCanonical(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Validates and normalises one row. Errors become a rejection; they never throw. */
export function normalizeRecord(raw: RawRecord, limits: IngestionLimits): RecordResult {
  let externalId: string | null = null;
  try {
    externalId = readExternalId(raw.fields);
    const startedRaw = raw.fields.started_at;
    if (isBlank(startedRaw)) throw new RowError('missing_field', 'started_at', 'started_at is required');
    if (typeof startedRaw !== 'string') throw new RowError('invalid_field', 'started_at', 'started_at must be a string');
    const timezone = optionalString(raw.fields, 'timezone');
    const ts = normalizeTimestamp(startedRaw, timezone);
    if (!ts.ok) throw new RowError('invalid_timestamp', timezone !== null && ts.message.startsWith('timezone') ? 'timezone' : 'started_at', ts.message);

    const meta = Object.fromEntries(METADATA_FIELDS.map((name) => [name, readMetadata(raw.fields, name)])) as Record<
      (typeof METADATA_FIELDS)[number],
      ReturnType<typeof readMetadata>
    >;

    const turns = readTurns(raw.fields, limits);
    const { segments, transcriptText, redactionCounts } = buildSegments(turns, limits.maxSegmentChars);
    if (segments.length === 0) throw new RowError('empty_transcript', 'transcript', 'transcript has no text');
    if (segments.length > limits.maxSegments) {
      throw new RowError('too_many_segments', 'transcript', `transcript produces more than ${limits.maxSegments} segments`);
    }

    const contentHash = hashCanonical([
      'cie.conversation.v1',
      externalId,
      ts.utc.toISOString(),
      ts.sourceTimezone,
      meta.product.raw,
      meta.region.raw,
      meta.team.raw,
      meta.channel.raw,
      turns.map((t) => {
        const { role, label } = normalizeSpeaker(t.speakerLabel);
        // For numbered speakers the number is the speaker's identity, so it is part of the hash (D12).
        // Recognised roles hash by role only, which keeps every other conversation's hash unchanged.
        return role === 'unknown' && label !== null
          ? [role, normalizeText(t.text), t.startMs, t.endMs, label]
          : [role, normalizeText(t.text), t.startMs, t.endMs];
      }),
    ]);
    for (const name of METADATA_FIELDS) mergeCounts(redactionCounts, meta[name].counts);

    return {
      ok: true,
      value: {
        rowNumber: raw.rowNumber,
        externalId,
        startedAt: ts.utc,
        sourceTimezone: ts.sourceTimezone,
        product: meta.product.stored,
        region: meta.region.stored,
        team: meta.team.stored,
        channel: meta.channel.stored,
        segments,
        transcriptText,
        contentHash,
        redactionCounts,
      },
    };
  } catch (error) {
    if (!(error instanceof RowError)) throw error;
    return {
      ok: false,
      rejection: { rowNumber: raw.rowNumber, externalId, code: error.code, field: error.field, message: error.message },
    };
  }
}
