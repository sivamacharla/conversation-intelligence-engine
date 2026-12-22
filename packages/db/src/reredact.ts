import { maskAcrossTurns, mergeCounts, REDACTION_TYPES, REDACTION_VERSION, redactWithSpans, speakerIdentity, type RedactedTurn, type RedactionCounts } from '@cie/ingestion';
import type { PrismaClient } from '@prisma/client';
import { countsRecord } from './dto';
import { previewOf } from './ingestion-sink';

const LEGACY_PLACEHOLDER = new RegExp(`\\[(${REDACTION_TYPES.join('|')})\\]`, 'g');

export interface ReredactResult {
  /** Conversations looked at (stored under an older redaction version). */
  scanned: number;
  /** Conversations whose text changed because the current rules found more to mask. */
  changed: number;
  /** Masks added by the current rules. */
  added: RedactionCounts;
}

/**
 * Re-applies the current redactor to conversations stored under an older redaction version
 * (Phase B: previously ingested data containing what earlier rules missed). The raw text is gone,
 * but stored text keeps every character outside a mask, so the current rules (Unicode folding,
 * wider separators, cross-turn masking) can still find what the old ones missed.
 *
 * - Segments without recorded spans (before redact-v2) get spans for their existing placeholders;
 *   such placeholders are assumed to be masks, as the UI already showed them.
 * - Offsets, transcript text, preview, character count and redaction counts are rebuilt; the content
 *   hash is kept, because it identifies the original upload, not its masked form.
 * - Each conversation is updated in its own transaction, guarded on its redaction version, so a
 *   concurrent run never applies the same change twice. Running it again changes nothing.
 */
export async function reredactConversations(
  prisma: PrismaClient,
  options: { organizationId?: string; batchSize?: number } = {},
): Promise<ReredactResult> {
  const batchSize = options.batchSize ?? 100;
  const result: ReredactResult = { scanned: 0, changed: 0, added: {} };
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.conversation.findMany({
      where: { redactionVersion: { not: REDACTION_VERSION }, ...(options.organizationId ? { organizationId: options.organizationId } : {}) },
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true },
    });
    if (!page.length) break;
    for (const { id } of page) {
      result.scanned++;
      const added = await reredactOne(prisma, id);
      if (added) {
        result.changed++;
        mergeCounts(result.added, added);
      }
    }
    cursor = page[page.length - 1]!.id;
  }
  return result;
}

async function reredactOne(prisma: PrismaClient, id: string): Promise<RedactionCounts | null> {
  return prisma.$transaction(async (tx) => {
    const conversation = await tx.conversation.findUnique({ where: { id }, include: { segments: { orderBy: { segmentIndex: 'asc' } } } });
    if (!conversation || conversation.redactionVersion === REDACTION_VERSION) return null;

    const turns: RedactedTurn[] = conversation.segments.map((segment) => {
      const redacted = redactWithSpans(segment.text);
      // Placeholders already in the text: recorded spans if there are any, else (legacy rows) every
      // placeholder that is not one of the masks just added.
      const fresh = new Set(redacted.spans.map((s) => s.start));
      const legacy = Array.isArray(segment.redactions)
        ? []
        : [...redacted.text.matchAll(LEGACY_PLACEHOLDER)]
            .filter((m) => !fresh.has(m.index))
            .map((m) => ({ type: m[1] as (typeof REDACTION_TYPES)[number], start: m.index, end: m.index + m[0].length }));
      const kept = Array.isArray(segment.redactions) ? shiftRecorded(segment.text, redacted.text, segment.redactions as Array<{ type: string; start: number; end: number }>) : legacy;
      return {
        speaker: speakerIdentity(segment.speaker, segment.speakerLabel),
        text: redacted.text,
        spans: [...kept, ...redacted.spans].sort((a, b) => a.start - b.start),
        counts: { ...redacted.counts },
      };
    });
    maskAcrossTurns(turns);

    const added: RedactionCounts = {};
    for (const turn of turns) mergeCounts(added, turn.counts);
    const unchanged = turns.every((t, i) => t.text === conversation.segments[i]!.text) && conversation.segments.every((s) => Array.isArray(s.redactions));

    let cursor = 0;
    const offsets = turns.map((t, i) => {
      if (i > 0) cursor += 1;
      const start = cursor;
      cursor += t.text.length;
      return { start, end: cursor };
    });
    const transcriptText = turns.map((t) => t.text).join('\n');
    for (const [i, segment] of conversation.segments.entries()) {
      await tx.transcriptSegment.update({
        where: { id: segment.id },
        data: {
          text: turns[i]!.text,
          charStart: offsets[i]!.start,
          charEnd: offsets[i]!.end,
          redactions: turns[i]!.spans.map((s) => ({ type: s.type, start: s.start, end: s.end })),
        },
      });
    }
    const counts: RedactionCounts = mergeCounts({ ...countsRecord(conversation.redactionCounts) }, added);
    const updated = await tx.conversation.updateMany({
      where: { id, redactionVersion: conversation.redactionVersion },
      data: {
        transcriptText,
        preview: previewOf(transcriptText),
        charCount: transcriptText.length,
        redactionCounts: counts,
        redactionVersion: REDACTION_VERSION,
      },
    });
    if (updated.count !== 1) throw new Error('conversation changed during re-redaction');
    // null: nothing changed (only the version moved); otherwise the masks added (possibly none, when
    // only spans were recorded for legacy placeholders).
    return unchanged ? null : added;
  });
}

/** Recorded spans of the old text, moved to where those placeholders are in the re-redacted text. */
function shiftRecorded(before: string, after: string, spans: Array<{ type: string; start: number; end: number }>) {
  const out: Array<{ type: (typeof REDACTION_TYPES)[number]; start: number; end: number }> = [];
  let searchFrom = 0;
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const token = before.slice(span.start, span.end);
    const at = after.indexOf(token, searchFrom);
    if (at < 0 || !(REDACTION_TYPES as readonly string[]).includes(span.type)) continue;
    out.push({ type: span.type as (typeof REDACTION_TYPES)[number], start: at, end: at + token.length });
    searchFrom = at + token.length;
  }
  return out;
}
