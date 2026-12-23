import { criticAgent, type CriticInput, type CriticReason, type Verdicts } from './agents/critic';
import { extractionAgent, MAX_PRODUCTS, type ExtractionDraft, type FieldResult, type FieldReview, type TopicClaim } from './agents/extraction';
import { runAgent, type AgentContext } from './runtime/agent';
import { CLAIM_FIELDS, EXTRACTION_FIELDS, UNKNOWN_TOPIC, type ClaimField, type ConversationView, type Evidence, type ExtractionField, type TaxonomyTopic } from './schemas';
import type { Problem } from './validators';

export interface TopicAssignment {
  key: string;
  confidence: number;
  evidence: Evidence[];
  /** Only the primary topic is checked by the critic; secondary topics are never "accepted". */
  review: Exclude<FieldReview, 'rejected'>;
  reasons: string[];
}

export interface ExtractionRecord {
  conversationId: string;
  status: 'accepted' | 'needs_review';
  fields: Record<ExtractionField, FieldResult & { critic: Verdicts[ExtractionField] | null }>;
  /** Primary first. Empty means unclassified (no topic could be quoted). */
  topics: TopicAssignment[];
  /** The critic's verdict on the primary topic, or null when there is none. */
  topicCritic: Verdicts['topic'] | null;
  /** min(model confidence, support): never above what was verified. */
  confidence: number;
  /** What the model said about itself; self-reported and not calibrated. */
  modelConfidence: number;
  /** Accepted claims over claims made (fields that are present or explicitly none, plus the primary topic). */
  support: number;
  /** Regeneration rounds used after the first extraction. */
  rounds: number;
  modelCalls: number;
  flags: string[];
  problems: Problem[];
}

const quotes = (evidence: Evidence[]) => evidence.map((e) => ({ segmentId: e.segmentId, quote: e.quote }));

function claimsOf(draft: ExtractionDraft, only?: ReadonlySet<ClaimField>): CriticInput['claims'] {
  const claims: CriticInput['claims'] = {};
  for (const field of EXTRACTION_FIELDS) {
    const f = draft.fields[field];
    if (only && !only.has(field)) continue;
    if (f.status === 'not_mentioned' || f.review === 'rejected') continue;
    claims[field] = { status: f.status, value: f.value, evidence: quotes(f.evidence) };
  }
  const primary = draft.topics[0];
  if (primary && (!only || only.has('topic'))) claims.topic = { status: 'present', value: primary.key, evidence: quotes(primary.evidence) };
  return claims;
}

/**
 * Generator-critic loop for one conversation: extract, have the critic check every claim (each
 * field and the primary topic), then regenerate only the failed claims (at most `maxRounds` times)
 * and check those again. Claims the critic still fails, or is unsure about, are kept but marked for
 * human review; they are never silently dropped or silently accepted.
 */
export async function extractWithCritic(
  conversation: ConversationView,
  taxonomy: TaxonomyTopic[],
  ctx: AgentContext,
  options: { maxRounds?: number; products?: readonly string[] } = {},
): Promise<ExtractionRecord> {
  const maxRounds = Math.min(3, Math.max(0, options.maxRounds ?? 1));
  const products = (options.products ?? []).slice(0, MAX_PRODUCTS);
  const first = await runAgent(extractionAgent, { conversation, taxonomy, products, feedback: [] }, ctx);
  let draft = first.result;
  const problems = [...first.problems];
  let calls = first.calls;
  let verdicts: Verdicts = {};
  const firstClaims = claimsOf(draft);
  if (Object.keys(firstClaims).length) {
    const review = await runAgent(criticAgent, { conversation, claims: firstClaims, taxonomy }, ctx);
    verdicts = review.result;
    calls += review.calls;
    problems.push(...review.problems);
  }
  let rounds = 0;
  while (rounds < maxRounds) {
    const failed = CLAIM_FIELDS.filter((f) => verdicts[f]?.outcome === 'fail');
    if (failed.length === 0) break;
    rounds++;
    const feedback = failed.map((field) => {
      const reason = verdicts[field]!.reason;
      return { field, reason: reason === 'no_verdict' || reason === 'conflicting_verdicts' ? ('insufficient_evidence' as const) : reason };
    });
    // Only what the critic rejected is asked again, so a stronger model can be paid for just these.
    const next = await runAgent(extractionAgent, { conversation, taxonomy, products, feedback }, { ...ctx, route: 'extraction.revise' });
    calls += next.calls;
    problems.push(...next.problems);
    const redo = new Set<ClaimField>(failed);
    const fields = { ...draft.fields };
    for (const f of failed) if (f !== 'topic') fields[f] = next.result.fields[f];
    draft = { ...draft, fields, topics: redo.has('topic') ? next.result.topics : draft.topics, reanchoredEvidence: draft.reanchoredEvidence + next.result.reanchoredEvidence };
    for (const f of failed) delete verdicts[f];
    const claims = claimsOf(draft, redo);
    if (Object.keys(claims).length) {
      const review = await runAgent(criticAgent, { conversation, claims, taxonomy }, ctx);
      calls += review.calls;
      problems.push(...review.problems);
      verdicts = { ...verdicts, ...review.result };
    }
  }
  const fields = {} as ExtractionRecord['fields'];
  let claimed = 0;
  let accepted = 0;
  for (const name of EXTRACTION_FIELDS) {
    const f = draft.fields[name];
    const verdict = verdicts[name] ?? null;
    let { review } = f;
    const reasons = [...f.reasons];
    if (review !== 'rejected' && verdict && verdict.outcome !== 'pass') {
      review = 'needs_review';
      reasons.push(`critic_${verdict.outcome}:${verdict.reason}`);
    }
    if (f.status !== 'not_mentioned') {
      claimed++;
      if (review === 'accepted') accepted++;
    }
    fields[name] = { ...f, review, reasons, critic: verdict };
  }
  const topicCritic = draft.topics.length ? (verdicts.topic ?? { outcome: 'uncertain' as const, reason: 'no_verdict' as CriticReason }) : null;
  const topics = draft.topics.map((t: TopicClaim, i): TopicAssignment => {
    const reasons: string[] = [];
    if (t.suspect) reasons.push('evidence_in_suspected_injection');
    if (i === 0 && topicCritic && topicCritic.outcome !== 'pass') reasons.push(`critic_${topicCritic.outcome}:${topicCritic.reason}`);
    if (i > 0) reasons.push('not_verified');
    return { key: t.key, confidence: t.confidence, evidence: t.evidence, review: reasons.length ? 'needs_review' : 'accepted', reasons };
  });
  if (topics[0]) {
    claimed++;
    if (topics[0].review === 'accepted') accepted++;
  }
  const flags: string[] = [];
  if (draft.suspectedInjectionSegmentIds.length) flags.push('suspected_prompt_injection');
  if (draft.reanchoredEvidence) flags.push('evidence_reanchored');
  if (problems.some((p) => p.severity === 'error')) flags.push('validation_errors');
  if (!topics.length) flags.push('unclassified');
  const support = claimed ? accepted / claimed : 1;
  return {
    conversationId: conversation.id,
    status: claimed === accepted ? 'accepted' : 'needs_review',
    fields,
    topics,
    topicCritic,
    confidence: Math.round(Math.min(draft.confidence, support) * 1_000) / 1_000,
    modelConfidence: draft.confidence,
    support,
    rounds,
    modelCalls: calls,
    flags,
    problems,
  };
}

/** The primary topic key of a record, or "unclassified". */
export const primaryTopic = (r: Pick<ExtractionRecord, 'topics'>): string => r.topics[0]?.key ?? UNKNOWN_TOPIC;
