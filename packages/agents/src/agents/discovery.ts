import { z } from 'zod';
import type { AgentDefinition } from '../runtime/agent';
import { DiscoveryProposal, SegmentView, TOPIC_KEY, UNKNOWN_TOPIC, type TaxonomyTopic } from '../schemas';
import { sanitizeFreeText, sliceGraphemes, suspectedInjectionSegmentIds, type Problem } from '../validators';

export const DISCOVERY_VERSION = 'discovery.v1';
/** Characters of each sampled conversation sent to discovery (customer turns first). */
export const DISCOVERY_CHARS_PER_CONVERSATION = 1_200;

export const DiscoveryInput = z.object({
  conversations: z
    .array(z.object({ id: z.string(), product: z.string().nullable(), region: z.string().nullable(), segments: z.array(SegmentView).min(1) }))
    .min(1)
    .max(40),
  maxTopics: z.number().int().min(2).max(20),
});
export type DiscoveryInput = z.infer<typeof DiscoveryInput>;

export interface ProposedTopic extends TaxonomyTopic {
  emerging: boolean;
  evidence: Array<{ conversationId: string; segmentId: string }>;
}

export interface DiscoveryResult {
  topics: ProposedTopic[];
  /** Conversations of this chunk cited as evidence by at least one kept topic. */
  coveredConversationIds: string[];
}

/**
 * Keeps the customer's turns (they say why they called), then the agent's, within a character
 * budget. A turn is cut only at a grapheme boundary. System-only or empty conversations give an
 * empty view; discovery leaves them out rather than failing the whole sample.
 */
export function discoveryView(segments: SegmentView[]): SegmentView[] {
  const useful = (s: SegmentView) => s.text.trim().length > 0;
  const ordered = [...segments.filter((s) => (s.speaker === 'customer' || s.speaker === 'unknown') && useful(s)), ...segments.filter((s) => s.speaker === 'agent' && useful(s))];
  const kept: SegmentView[] = [];
  let used = 0;
  for (const s of ordered) {
    if (used >= DISCOVERY_CHARS_PER_CONVERSATION) break;
    const text = sliceGraphemes(s.text, DISCOVERY_CHARS_PER_CONVERSATION - used);
    if (!text) break;
    kept.push({ ...s, text });
    used += text.length;
  }
  return kept.sort((a, b) => a.index - b.index);
}

export const discoveryAgent: AgentDefinition<DiscoveryInput, DiscoveryProposal, DiscoveryResult> = {
  name: 'discovery',
  version: DISCOVERY_VERSION,
  purpose: 'discovery.propose',
  input: DiscoveryInput,
  output: DiscoveryProposal,
  outputName: 'discovery_proposal',
  maxOutputTokens: 2_000,
  system:
    'You analyse redacted customer-support conversations and propose a topic taxonomy: the distinct reasons customers contact support. Topics must be specific enough to act on and must not overlap.',
  task: (input) =>
    `Propose at most ${input.maxTopics} topics. For each give a snake_case key, a short label, a one-sentence description, whether it looks new or growing (emerging), and 1 to 5 evidence references (conversationId and segmentId) to customer turns in the data that show it. Only propose a topic you can cite. Set schemaVersion to "discovery.v1".`,
  data: (input) => ({ conversations: input.conversations }),
  review(input, output) {
    const problems: Problem[] = [];
    const segments = new Map<string, { conversationId: string; text: string }>();
    const injected = new Set<string>();
    for (const c of input.conversations) {
      for (const s of c.segments) segments.set(`${c.id}\u0000${s.id}`, { conversationId: c.id, text: s.text });
      for (const id of suspectedInjectionSegmentIds(c.segments)) injected.add(`${c.id}\u0000${id}`);
    }
    const byKey = new Map<string, ProposedTopic>();
    output.topics.forEach((topic, t) => {
      if (topic.key === UNKNOWN_TOPIC || !TOPIC_KEY.test(topic.key)) {
        problems.push({ code: 'reserved_or_invalid_key', path: `topics.${t}.key`, severity: 'warning' });
        return;
      }
      const evidence = topic.evidence.filter((e, i) => {
        const segment = segments.get(`${e.conversationId}\u0000${e.segmentId}`);
        if (!segment) problems.push({ code: 'evidence_ref_invalid', path: `topics.${t}.evidence.${i}`, severity: 'warning' });
        return segment !== undefined;
      });
      const trusted = evidence.filter((e) => !injected.has(`${e.conversationId}\u0000${e.segmentId}`));
      if (evidence.length === 0) return;
      if (trusted.length === 0) {
        problems.push({ code: 'evidence_in_suspected_injection', path: `topics.${t}`, severity: 'warning' });
        return;
      }
      const existing = byKey.get(topic.key);
      if (existing) {
        problems.push({ code: 'duplicate_key_merged', path: `topics.${t}.key`, severity: 'warning' });
        for (const e of trusted) if (!existing.evidence.some((x) => x.conversationId === e.conversationId && x.segmentId === e.segmentId)) existing.evidence.push(e);
        return;
      }
      byKey.set(topic.key, {
        key: topic.key,
        label: sanitizeFreeText(topic.label, 80),
        description: sanitizeFreeText(topic.description, 300),
        emerging: topic.emerging,
        evidence: trusted.slice(0, 5),
      });
    });
    const topics = [...byKey.values()].sort((a, b) => b.evidence.length - a.evidence.length || a.key.localeCompare(b.key)).slice(0, input.maxTopics);
    if (topics.length === 0) problems.push({ code: 'no_supported_topics', path: 'topics', severity: 'error' });
    const covered = new Set(topics.flatMap((t) => t.evidence.map((e) => e.conversationId)));
    return { result: { topics, coveredConversationIds: [...covered].sort() }, problems };
  },
};

/** Merges per-chunk proposals by key (evidence is unioned) and caps the taxonomy size. */
export function mergeProposals(results: DiscoveryResult[], maxTopics: number): ProposedTopic[] {
  const byKey = new Map<string, ProposedTopic>();
  for (const r of results) {
    for (const t of r.topics) {
      const existing = byKey.get(t.key);
      if (!existing) byKey.set(t.key, { ...t, evidence: [...t.evidence] });
      else {
        existing.emerging ||= t.emerging;
        for (const e of t.evidence) if (existing.evidence.length < 10 && !existing.evidence.some((x) => x.segmentId === e.segmentId && x.conversationId === e.conversationId)) existing.evidence.push(e);
      }
    }
  }
  return [...byKey.values()].sort((a, b) => b.evidence.length - a.evidence.length || a.key.localeCompare(b.key)).slice(0, maxTopics);
}
