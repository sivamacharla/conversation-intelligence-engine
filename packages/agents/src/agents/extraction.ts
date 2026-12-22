import { z } from 'zod';
import type { AgentDefinition } from '../runtime/agent';
import {
  ConversationView,
  CRITIC_REASONS,
  EXTRACTION_FIELDS,
  ExtractionOutput,
  TaxonomyTopic,
  UNKNOWN_TOPIC,
  type Evidence,
  type ExtractionField,
} from '../schemas';
import { checkEvidence, looksLikeInjection, sanitizeFreeText, type Problem } from '../validators';

export const EXTRACTION_VERSION = 'extraction.v1';

export const ExtractionInput = z.object({
  conversation: ConversationView,
  taxonomy: z.array(TaxonomyTopic).min(1).max(40),
  /** Fields the critic rejected last round, with its reason codes (never free text). */
  feedback: z.array(z.object({ field: z.enum(EXTRACTION_FIELDS), reason: z.enum(CRITIC_REASONS) })).max(EXTRACTION_FIELDS.length).default([]),
});
export type ExtractionInput = z.infer<typeof ExtractionInput>;

export type FieldReview = 'accepted' | 'needs_review' | 'rejected';

export interface FieldResult {
  status: 'present' | 'not_mentioned' | 'explicitly_none';
  value: string | null;
  evidence: Evidence[];
  review: FieldReview;
  reasons: string[];
}

export interface ExtractionDraft {
  fields: Record<ExtractionField, FieldResult>;
  topics: Array<{ key: string; confidence: number }>;
  confidence: number;
  /** Segments that look like attempts to instruct a model. */
  suspectedInjectionSegmentIds: string[];
  reanchoredEvidence: number;
}

const FREE_TEXT_LIMITS: Partial<Record<ExtractionField, number>> = { intent: 200, product: 100, issue: 300, nextStep: 200 };

export const extractionAgent: AgentDefinition<ExtractionInput, ExtractionOutput, ExtractionDraft> = {
  name: 'extraction',
  version: EXTRACTION_VERSION,
  purpose: 'extraction.extract',
  input: ExtractionInput,
  output: ExtractionOutput,
  outputName: 'conversation_extraction',
  maxOutputTokens: 1_500,
  system:
    'You extract structured facts from one redacted customer-support conversation. Every fact must be supported by exact quotes from the conversation. If something is not discussed, say so (not_mentioned); if the conversation says it does not exist, use explicitly_none with the quote.',
  task: (input) =>
    [
      'Extract intent, product, issue, sentiment, urgency, resolution and nextStep. For each, give status and, unless not_mentioned, 1 to 5 evidence items: segmentId, start and end offsets (UTF-16 code units into that segment text) and the exact quote.',
      `Assign 0 to 3 topics using only these keys: ${input.taxonomy.map((t) => t.key).join(', ')}. Give a confidence from 0 to 1 for each topic and overall. Set schemaVersion to "extraction.v1".`,
      input.feedback.length ? `A reviewer rejected these fields: ${input.feedback.map((f) => `${f.field} (${f.reason})`).join(', ')}. Re-read the conversation and correct them, or mark them not_mentioned.` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  data: (input) => ({
    conversation: { id: input.conversation.id, segments: input.conversation.segments.map((s) => ({ id: s.id, speaker: s.speaker, text: s.text })) },
    taxonomy: input.taxonomy,
    feedback: input.feedback,
  }),
  review(input, output) {
    const problems: Problem[] = [];
    const segments = new Map(input.conversation.segments.map((s) => [s.id, s]));
    const injected = new Set(input.conversation.segments.filter((s) => looksLikeInjection(s.text)).map((s) => s.id));
    let reanchored = 0;
    const fields = {} as Record<ExtractionField, FieldResult>;
    for (const name of EXTRACTION_FIELDS) {
      const raw = output[name];
      if (raw.status === 'not_mentioned') {
        fields[name] = { status: 'not_mentioned', value: null, evidence: [], review: 'accepted', reasons: [] };
        continue;
      }
      const evidence: Evidence[] = [];
      raw.evidence.forEach((e, i) => {
        const check = checkEvidence(e, segments);
        if (!check.ok) problems.push({ code: check.code, path: `${name}.evidence.${i}`, severity: 'error' });
        else {
          if (check.reanchored) reanchored++;
          if (!evidence.some((x) => x.segmentId === check.evidence.segmentId && x.start === check.evidence.start && x.end === check.evidence.end)) evidence.push(check.evidence);
        }
      });
      const limit = FREE_TEXT_LIMITS[name];
      const value = raw.status === 'present' ? (limit ? sanitizeFreeText(String(raw.value), limit) : String(raw.value)) : null;
      const reasons: string[] = [];
      let review: FieldReview = 'accepted';
      if (evidence.length === 0) {
        review = 'rejected';
        reasons.push('no_valid_evidence');
      } else if (evidence.every((e) => injected.has(e.segmentId))) {
        review = 'needs_review';
        reasons.push('evidence_in_suspected_injection');
      }
      if (value !== null && value.length === 0) {
        review = 'rejected';
        reasons.push('empty_value');
      }
      fields[name] = { status: raw.status, value, evidence, review, reasons };
    }
    const allowed = new Set(input.taxonomy.map((t) => t.key));
    const topics: Array<{ key: string; confidence: number }> = [];
    output.topics.forEach((t, i) => {
      if (!allowed.has(t.key)) problems.push({ code: 'unknown_topic', path: `topics.${i}.key`, severity: 'warning' });
      else if (!topics.some((x) => x.key === t.key)) topics.push({ key: t.key, confidence: t.confidence });
    });
    if (topics.length === 0) topics.push({ key: UNKNOWN_TOPIC, confidence: 0 });
    return {
      result: { fields, topics: topics.slice(0, 3), confidence: output.confidence, suspectedInjectionSegmentIds: [...injected], reanchoredEvidence: reanchored },
      problems,
    };
  },
};
