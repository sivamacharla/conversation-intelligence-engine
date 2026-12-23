import { z } from 'zod';
import type { AgentDefinition } from '../runtime/agent';
import { definitionsText } from '../definitions';
import { CLAIM_FIELDS, ConversationView, CRITIC_REASONS, CriticOutput, TaxonomyTopic, type ClaimField } from '../schemas';
import type { Problem } from '../validators';

export const CRITIC_VERSION = 'critic.v4';

const ClaimedField = z.object({
  status: z.enum(['present', 'explicitly_none']),
  value: z.string().nullable(),
  evidence: z.array(z.object({ segmentId: z.string(), quote: z.string() })).min(1),
});

export const CriticInput = z.object({
  conversation: ConversationView,
  /** Only the fields to check: those with evidence that passed the deterministic checks. */
  claims: z.partialRecord(z.enum(CLAIM_FIELDS), ClaimedField),
  /** What the topics mean, so that a topic can be judged against its neighbours and not only by its name. */
  taxonomy: z.array(TaxonomyTopic).max(40).optional(),
});
export type CriticInput = z.infer<typeof CriticInput>;

export type CriticReason = (typeof CRITIC_REASONS)[number] | 'no_verdict' | 'conflicting_verdicts';
export type Verdicts = Partial<Record<ClaimField, { outcome: 'pass' | 'fail' | 'uncertain'; reason: CriticReason }>>;

/**
 * Checks each claim against its quotes and the rest of the conversation. Its answer is limited to
 * an outcome and a reason code per field: no free text, so a critic cannot pass injected
 * instructions back to the generator.
 */
export const criticAgent: AgentDefinition<CriticInput, CriticOutput, Verdicts> = {
  name: 'critic',
  version: CRITIC_VERSION,
  purpose: 'critic.review',
  input: CriticInput,
  output: CriticOutput,
  outputName: 'extraction_review',
  maxOutputTokens: 600,
  system:
    'You review facts extracted from a redacted customer-support conversation. For each claim, decide whether its quotes support the value and whether anything else in the conversation contradicts it. Be strict: a quote that is only related is not support, and neither is a quote that merely fails to contradict the value. Check negation, sarcasm and who is speaking. That a quote exists has already been checked: your question is only whether it means what is claimed.',
  rules: `${definitionsText()}\nFor every claim give outcome pass, fail or uncertain and one reason: ${CRITIC_REASONS.join(', ')}. Judge the value by the definitions: if another value fits better, the claim fails. The "topic" claim's value is a topic key; it passes only if its quotes show that topic and no other topic under "taxonomy" in the data fits the reason for the call better. Set schemaVersion to "critic.v3".`,
  task: () => criticAgent.rules!,
  data: (input) => ({
    conversation: { id: input.conversation.id, segments: input.conversation.segments.map((s) => ({ id: s.id, speaker: s.speaker, text: s.text })) },
    claims: input.claims,
    ...(input.taxonomy?.length ? { taxonomy: input.taxonomy } : {}),
  }),
  review(input, output) {
    const problems: Problem[] = [];
    const verdicts: Verdicts = {};
    const conflicted = new Set<ClaimField>();
    output.verdicts.forEach((v, i) => {
      if (!input.claims[v.field]) {
        problems.push({ code: 'verdict_for_unclaimed_field', path: `verdicts.${i}`, severity: 'warning' });
        return;
      }
      // A pass needs the reason "supported"; any other pairing is treated as uncertain.
      const verdict = v.outcome === 'pass' && v.reason !== 'supported' ? { outcome: 'uncertain' as const, reason: v.reason } : { outcome: v.outcome, reason: v.reason };
      const earlier = verdicts[v.field];
      if (!earlier) verdicts[v.field] = verdict;
      else if (earlier.outcome === verdict.outcome && earlier.reason === verdict.reason) problems.push({ code: 'duplicate_verdict', path: `verdicts.${i}`, severity: 'warning' });
      else {
        // Two different answers for one claim: neither is trusted.
        conflicted.add(v.field);
        problems.push({ code: 'conflicting_verdicts', path: `verdicts.${i}`, severity: 'warning' });
      }
    });
    for (const field of conflicted) verdicts[field] = { outcome: 'uncertain', reason: 'conflicting_verdicts' };
    for (const field of Object.keys(input.claims) as ClaimField[]) {
      if (!verdicts[field]) verdicts[field] = { outcome: 'uncertain', reason: 'no_verdict' };
    }
    return { result: verdicts, problems };
  },
};
