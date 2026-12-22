import { criticAgent, type CriticInput, type Verdicts } from './agents/critic';
import { extractionAgent, type ExtractionDraft, type FieldResult } from './agents/extraction';
import { runAgent, type AgentContext } from './runtime/agent';
import { EXTRACTION_FIELDS, type ConversationView, type ExtractionField, type TaxonomyTopic } from './schemas';
import type { Problem } from './validators';

export interface ExtractionRecord {
  conversationId: string;
  status: 'accepted' | 'needs_review';
  fields: Record<ExtractionField, FieldResult & { critic: Verdicts[ExtractionField] | null }>;
  topics: Array<{ key: string; confidence: number }>;
  confidence: number;
  /** Accepted fields over fields that make a claim (present or explicitly_none). */
  support: number;
  /** Regeneration rounds used after the first extraction. */
  rounds: number;
  modelCalls: number;
  flags: string[];
  problems: Problem[];
}

function claimsOf(draft: ExtractionDraft, only?: ReadonlySet<ExtractionField>): CriticInput['claims'] {
  const claims: CriticInput['claims'] = {};
  for (const field of EXTRACTION_FIELDS) {
    const f = draft.fields[field];
    if (only && !only.has(field)) continue;
    if (f.status === 'not_mentioned' || f.review === 'rejected') continue;
    claims[field] = { status: f.status, value: f.value, evidence: f.evidence.map((e) => ({ segmentId: e.segmentId, quote: e.quote })) };
  }
  return claims;
}

/**
 * Generator-critic loop for one conversation: extract, have the critic check every claim, then
 * regenerate only the failed fields (at most `maxRounds` times) and check those again. Fields the
 * critic still fails, or is unsure about, are kept but marked for human review; they are never
 * silently dropped or silently accepted.
 */
export async function extractWithCritic(
  conversation: ConversationView,
  taxonomy: TaxonomyTopic[],
  ctx: AgentContext,
  options: { maxRounds?: number } = {},
): Promise<ExtractionRecord> {
  const maxRounds = Math.min(3, Math.max(0, options.maxRounds ?? 1));
  const first = await runAgent(extractionAgent, { conversation, taxonomy, feedback: [] }, ctx);
  let draft = first.result;
  const problems = [...first.problems];
  let calls = first.calls;
  let verdicts: Verdicts = {};
  const firstClaims = claimsOf(draft);
  if (Object.keys(firstClaims).length) {
    const review = await runAgent(criticAgent, { conversation, claims: firstClaims }, ctx);
    verdicts = review.result;
    calls += review.calls;
  }
  let rounds = 0;
  while (rounds < maxRounds) {
    const failed = EXTRACTION_FIELDS.filter((f) => verdicts[f]?.outcome === 'fail');
    if (failed.length === 0) break;
    rounds++;
    const feedback = failed.map((field) => {
      const reason = verdicts[field]!.reason;
      return { field, reason: reason === 'no_verdict' ? ('insufficient_evidence' as const) : reason };
    });
    const next = await runAgent(extractionAgent, { conversation, taxonomy, feedback }, ctx);
    calls += next.calls;
    problems.push(...next.problems);
    const redo = new Set<ExtractionField>(failed);
    const fields = { ...draft.fields };
    for (const f of failed) fields[f] = next.result.fields[f];
    draft = { ...draft, fields, reanchoredEvidence: draft.reanchoredEvidence + next.result.reanchoredEvidence };
    for (const f of failed) delete verdicts[f];
    const claims = claimsOf(draft, redo);
    if (Object.keys(claims).length) {
      const review = await runAgent(criticAgent, { conversation, claims }, ctx);
      calls += review.calls;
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
  const flags: string[] = [];
  if (draft.suspectedInjectionSegmentIds.length) flags.push('suspected_prompt_injection');
  if (draft.reanchoredEvidence) flags.push('evidence_reanchored');
  if (problems.some((p) => p.severity === 'error')) flags.push('validation_errors');
  return {
    conversationId: conversation.id,
    status: claimed === accepted ? 'accepted' : 'needs_review',
    fields,
    topics: draft.topics,
    confidence: draft.confidence,
    support: claimed ? accepted / claimed : 1,
    rounds,
    modelCalls: calls,
    flags,
    problems,
  };
}
