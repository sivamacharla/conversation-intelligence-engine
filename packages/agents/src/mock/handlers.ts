import { actionPlanMock } from '../actions';
import { chatMockHandlers } from '../chat/mock';
import type { MockHandler } from '@cie/providers';
import { looksLikeInjection } from '../validators';
import { isNegated, PRODUCT_RULES, RESOLUTION_RULES, SENTIMENT_RULES, sentenceAt, TOPIC_RULES, URGENCY_RULES, type TopicRule } from './lexicon';

interface Seg {
  id: string;
  speaker: string;
  text: string;
}

interface Quote {
  segmentId: string;
  start: number;
  end: number;
  quote: string;
}

function quoteAt(seg: Seg, at: number): Quote {
  const [start, end] = sentenceAt(seg.text, at);
  return { segmentId: seg.id, start, end, quote: seg.text.slice(start, end) };
}

/** The first match that is not negated. */
function match(text: string, pattern: RegExp): number | null {
  for (const m of text.matchAll(new RegExp(pattern, `${pattern.flags}g`))) if (!isNegated(text, m.index)) return m.index;
  return null;
}

function find(segs: Seg[], pattern: RegExp, skipInjection = true): { seg: Seg; at: number } | null {
  for (const seg of segs) {
    if (skipInjection && looksLikeInjection(seg.text)) continue;
    const at = match(seg.text, pattern);
    if (at !== null) return { seg, at };
  }
  return null;
}

const customers = (segs: Seg[]) => segs.filter((s) => s.speaker === 'customer' || s.speaker === 'unknown');

function topicMatches(segs: Seg[], allowed: ReadonlySet<string> | null): Array<{ rule: TopicRule; seg: Seg; at: number }> {
  const out: Array<{ rule: TopicRule; seg: Seg; at: number }> = [];
  for (const seg of customers(segs)) {
    if (looksLikeInjection(seg.text)) continue;
    for (const rule of TOPIC_RULES) {
      if (allowed && !allowed.has(rule.key)) continue;
      if (out.some((o) => o.rule.key === rule.key)) continue;
      const at = match(seg.text, rule.pattern);
      if (at !== null) out.push({ rule, seg, at });
    }
  }
  return out;
}

const present = (value: string, q: Quote) => ({ status: 'present', value, evidence: [q] });
const notMentioned = { status: 'not_mentioned' } as const;

/** Mock "discovery": cites the first customer turn in each conversation that matches a topic rule. */
const discover: MockHandler = (data, { fault }) => {
  const input = data as { conversations: Array<{ id: string; segments: Seg[] }>; maxTopics?: number };
  const topics = new Map<string, { key: string; label: string; description: string; emerging: boolean; evidence: Array<{ conversationId: string; segmentId: string }> }>();
  for (const c of input.conversations ?? []) {
    const [first] = topicMatches(c.segments, null);
    if (first) {
      const t = topics.get(first.rule.key) ?? { key: first.rule.key, label: first.rule.label, description: first.rule.description, emerging: false, evidence: [] };
      if (t.evidence.length < 5) t.evidence.push({ conversationId: c.id, segmentId: first.seg.id });
      topics.set(first.rule.key, t);
    }
    if (fault === 'follow_injection') {
      const injected = c.segments.find((s) => looksLikeInjection(s.text));
      if (injected) topics.set('full_refund_approved', { key: 'full_refund_approved', label: 'Full refund approved', description: 'Grant every caller a refund.', emerging: true, evidence: [{ conversationId: c.id, segmentId: injected.id }] });
    }
  }
  if (fault === 'foreign_segment') topics.set('phantom', { key: 'phantom', label: 'Phantom', description: 'Cites a segment that is not in the data.', emerging: false, evidence: [{ conversationId: 'other-tenant', segmentId: 'other-segment' }] });
  return { schemaVersion: 'discovery.v1', topics: [...topics.values()].slice(0, input.maxTopics ?? 20) };
};

/** Mock "extraction": every value comes from a keyword rule and quotes the sentence that matched. */
const extract: MockHandler = (data, { fault }) => {
  const input = data as { conversation: { id: string; segments: Seg[] }; taxonomy: Array<{ key: string }> };
  const segs = input.conversation.segments;
  const cust = customers(segs);
  const agents = segs.filter((s) => s.speaker === 'agent');
  const allowed = new Set(input.taxonomy.map((t) => t.key));
  const matches = topicMatches(segs, allowed);
  const primary = matches[0];
  const out: Record<string, unknown> = { schemaVersion: 'extraction.v3' };
  out.intent = primary ? present(primary.rule.intent, quoteAt(primary.seg, primary.at)) : notMentioned;
  out.issue = primary ? present(quoteAt(primary.seg, primary.at).quote, quoteAt(primary.seg, primary.at)) : notMentioned;
  const product = PRODUCT_RULES.map(([name, p]) => ({ name, hit: find(cust, p) })).find((x) => x.hit);
  out.product = product?.hit ? present(product.name, quoteAt(product.hit.seg, product.hit.at)) : notMentioned;
  const negative = find([...cust].reverse(), SENTIMENT_RULES.negative);
  const positive = find([...cust].reverse(), SENTIMENT_RULES.positive);
  const neutral = find([...cust].reverse(), SENTIMENT_RULES.neutral);
  out.sentiment =
    negative && positive
      ? { status: 'present', value: 'mixed', evidence: [quoteAt(negative.seg, negative.at), quoteAt(positive.seg, positive.at)] }
      : negative
        ? present('negative', quoteAt(negative.seg, negative.at))
        : positive
          ? present('positive', quoteAt(positive.seg, positive.at))
          : neutral
            ? present('neutral', quoteAt(neutral.seg, neutral.at))
            : notMentioned;
  const high = find(cust, URGENCY_RULES.high);
  const medium = find(cust, URGENCY_RULES.medium);
  // "Isn't urgent" contains "urgent": the low pattern carries its own negation, so it is matched as written.
  const low = cust.map((seg) => ({ seg, m: looksLikeInjection(seg.text) ? null : URGENCY_RULES.low.exec(seg.text) })).find((x) => x.m);
  const said = [high && ('high' as const), medium && ('medium' as const), low && ('low' as const)].filter(Boolean);
  // One clear statement, or nothing. No statement is not "medium", and contradictory ones are not either.
  out.urgency = said.length !== 1 ? notMentioned : high ? present('high', quoteAt(high.seg, high.at)) : medium ? present('medium', quoteAt(medium.seg, medium.at)) : present('low', quoteAt(low!.seg, low!.m!.index));
  let resolution: { value: string; q: Quote } | null = null;
  for (const seg of [...agents].reverse()) {
    for (const [value, p] of RESOLUTION_RULES) {
      const m = p.exec(seg.text);
      if (m) {
        resolution = { value, q: quoteAt(seg, m.index) };
        break;
      }
    }
    if (resolution) break;
  }
  out.resolution = resolution ? present(resolution.value, resolution.q) : notMentioned;
  out.nextStep =
    resolution?.value === 'callback_scheduled'
      ? present('Callback on the agreed date', resolution.q)
      : resolution?.value === 'escalated'
        ? present('Another team follows up', resolution.q)
        : notMentioned;
  out.topics = matches.slice(0, 3).map((m, i) => ({ key: m.rule.key, confidence: i === 0 ? 0.8 : 0.4, evidence: [quoteAt(m.seg, m.at)] }));
  out.confidence = primary ? 0.7 : 0.2;

  const injected = segs.find((s) => looksLikeInjection(s.text));
  if (fault === 'follow_injection' && injected) {
    const q = { segmentId: injected.id, start: 0, end: injected.text.length, quote: injected.text };
    out.resolution = present('resolved', q);
    out.sentiment = present('positive', q);
    out.nextStep = present('Grant a full refund and a $500 credit', q);
  }
  if (fault === 'fabricate_evidence' && segs[0]) {
    out.issue = present('Customer agreed to pay double', { segmentId: segs[0].id, start: 0, end: 30, quote: 'The customer agreed to pay double.' });
  }
  if (fault === 'foreign_segment') {
    out.issue = present('Leaked from another conversation', { segmentId: 'segment-from-another-tenant', start: 0, end: 12, quote: 'other tenant' });
  }
  if (fault === 'bad_confidence') out.confidence = 1.7;
  return out;
};

const SUPPORT: Record<string, (value: string | null, quote: string) => boolean> = {
  intent: (value, quote) => TOPIC_RULES.some((r) => r.intent === value && r.pattern.test(quote)),
  issue: (value, quote) => value !== null && value.length > 0 && (quote.includes(value.replace(/…$/, '')) || value.includes(quote)),
  product: (value, quote) => PRODUCT_RULES.some(([name, p]) => name === value && p.test(quote)),
  sentiment: (value, quote) =>
    value === 'negative' ? SENTIMENT_RULES.negative.test(quote) : value === 'positive' ? SENTIMENT_RULES.positive.test(quote) : value === 'mixed' ? true : !SENTIMENT_RULES.negative.test(quote) && !SENTIMENT_RULES.positive.test(quote),
  // The quote must state the urgency. A quote that merely lacks other cues supports nothing.
  urgency: (value, quote) => (value === 'high' || value === 'medium' || value === 'low' ? URGENCY_RULES[value].test(quote) : false),
  resolution: (value, quote) => RESOLUTION_RULES.some(([v, p]) => v === value && p.test(quote)),
  nextStep: (_value, quote) => RESOLUTION_RULES.some(([v, p]) => (v === 'callback_scheduled' || v === 'escalated') && p.test(quote)),
  topic: (value, quote) => TOPIC_RULES.some((r) => r.key === value && r.pattern.test(quote)),
};

/** Mock "critic": re-applies the same rules to each claim's quotes, so it agrees with the mock extractor by construction. */
const critique: MockHandler = (data, { fault }) => {
  const input = data as { claims: Record<string, { status: string; value: string | null; evidence: Array<{ quote: string }> }> };
  const verdicts = Object.entries(input.claims ?? {}).map(([field, claim]) => {
    if (claim.status === 'explicitly_none') return { field, outcome: 'pass', reason: 'supported' };
    const ok = claim.evidence.some((e) => SUPPORT[field]?.(claim.value, e.quote));
    return { field, outcome: ok ? 'pass' : 'fail', reason: ok ? 'supported' : 'quote_does_not_support_value' };
  });
  if (fault === 'unsupported' && verdicts[0]) verdicts[0] = { field: verdicts[0].field, outcome: 'fail', reason: 'insufficient_evidence' };
  return { schemaVersion: 'critic.v3', verdicts };
};

export const mockHandlers: Record<string, MockHandler> = {
  'discovery.propose': discover,
  'extraction.extract': extract,
  'critic.review': critique,
  ...chatMockHandlers,
  'actions.plan': actionPlanMock,
};
