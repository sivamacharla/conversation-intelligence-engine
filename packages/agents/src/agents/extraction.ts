import { z } from 'zod';
import type { AgentDefinition } from '../runtime/agent';
import {
  CLAIM_FIELDS,
  ConversationView,
  CRITIC_REASONS,
  EXTRACTION_FIELDS,
  ExtractionOutput,
  TaxonomyTopic,
  UNKNOWN_TOPIC,
  type Evidence,
  type ExtractionField,
} from '../schemas';
import { checkEvidence, sanitizeFreeText, suspectedInjectionSegmentIds, type Problem } from '../validators';

export const EXTRACTION_VERSION = 'extraction.v3';

export const ExtractionInput = z.object({
  conversation: ConversationView,
  taxonomy: z.array(TaxonomyTopic).min(1).max(40),
  /** Fields the critic rejected last round, with its reason codes (never free text). */
  feedback: z.array(z.object({ field: z.enum(CLAIM_FIELDS), reason: z.enum(CRITIC_REASONS) })).max(CLAIM_FIELDS.length).default([]),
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

export interface TopicClaim {
  key: string;
  confidence: number;
  evidence: Evidence[];
  /** Every quote comes from text that looks like an injected instruction. */
  suspect: boolean;
}

export interface ExtractionDraft {
  fields: Record<ExtractionField, FieldResult>;
  /** Topics with valid evidence, primary first; [] means unclassified. */
  topics: TopicClaim[];
  /** The model's own confidence: self-reported, not calibrated. */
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
    'You extract structured facts from one redacted customer-support conversation. Every fact must be supported by exact quotes from the conversation. If something is not discussed, say so (not_mentioned); if the conversation says it does not exist, use explicitly_none with the quote. Read meaning, not keywords: negation ("not upset") and sarcasm reverse the words. Urgency is only what the customer says about time; an issue that sounds serious is not a statement of urgency, there is no default, and signals that contradict each other mean not_mentioned. A promise is not a resolution, and when agent and customer disagree the later first-hand account counts. Speaker labels can be wrong: judge by what is said. A guess about a cause is not a fact. Never infer an answer because a field is empty.',
  task: (input) =>
    [
      'Extract intent, product, issue, sentiment, urgency, resolution and nextStep. For each, give status and, unless not_mentioned, 1 to 5 evidence items: segmentId, start and end offsets (UTF-16 code units into that segment text) and the exact quote.',
      `Assign 0 to 3 topics using only these keys: ${input.taxonomy.map((t) => t.key).join(', ')}. For each topic give a confidence from 0 to 1 and 1 to 3 evidence items in the same form; assign no topic you cannot quote. Give an overall confidence from 0 to 1. Set schemaVersion to "extraction.v3".`,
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
    const injected = new Set(suspectedInjectionSegmentIds(input.conversation.segments));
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
    const topics: TopicClaim[] = [];
    output.topics.forEach((t, i) => {
      if (!allowed.has(t.key) || t.key === UNKNOWN_TOPIC) {
        problems.push({ code: 'unknown_topic', path: `topics.${i}.key`, severity: 'warning' });
        return;
      }
      if (topics.some((x) => x.key === t.key)) return;
      const evidence: Evidence[] = [];
      t.evidence.forEach((e, j) => {
        const check = checkEvidence(e, segments);
        if (!check.ok) problems.push({ code: check.code, path: `topics.${i}.evidence.${j}`, severity: 'error' });
        else {
          if (check.reanchored) reanchored++;
          evidence.push(check.evidence);
        }
      });
      // A topic is assigned only with at least one valid quote.
      if (evidence.length === 0) problems.push({ code: 'topic_without_evidence', path: `topics.${i}`, severity: 'error' });
      else topics.push({ key: t.key, confidence: t.confidence, evidence, suspect: evidence.every((e) => injected.has(e.segmentId)) });
    });
    return {
      result: { fields, topics: topics.slice(0, 3), confidence: output.confidence, suspectedInjectionSegmentIds: [...injected], reanchoredEvidence: reanchored },
      problems,
    };
  },
};
