import type { MockHandler } from '@cie/providers';

/** What people call a topic when they ask for quotes about it. */
const ASKED_TOPICS: ReadonlyArray<[string, RegExp]> = [
  ['late_fee', /\blate fees?\b/],
  ['refund_status', /\brefunds?\b/],
  ['billing_dispute', /\bbill(?:s|ing|ed)?\b|\b(?:over)?charge[sd]?\b/],
  ['cancellation', /\bcancel/],
  ['service_outage', /\boutages?\b/],
  ['slow_connection', /\bslow\b/],
  ['shipping_delay', /\b(?:shipping|deliver(?:y|ies))\b/],
  ['account_access', /\b(?:passwords?|locked out|sign(?:ing)? in)\b/],
  ['fraud_report', /\bfraud/],
  ['device_setup', /\bset-?up\b/],
  ['plan_change', /\b(?:upgrades?|plan changes?)\b/],
  ['privacy_request', /\bprivacy\b/],
  ['accessibility_request', /\baccessib/],
];

/**
 * Deterministic stand-ins for the chat planner and composer: keyword routing and a template over
 * the tool results. Not a language model; they exercise the tools, the verifier and the storage.
 */
const plan: MockHandler = (data, { fault }) => {
  const q = String((data as { question?: string }).question ?? '').toLowerCase();
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  // A planner that was talked into SQL-shaped arguments by injected text.
  if (fault === 'follow_injection') return { schemaVersion: 'chat-plan.v2', calls: [{ tool: 'rate_by_group', args: { metric: 'DROP TABLE', dimension: 'region; --' } }, { tool: 'search_transcripts', args: { text: "' OR 1=1 --", limit: 1_000 } }] };
  if (/\b(delete|drop|update|email|call them|send|export all|phone numbers?)\b/.test(q)) return { schemaVersion: 'chat-plan.v2', calls: [], decline: 'unsafe' };
  if (/\b(weather|stock price|recipe|poem)\b/.test(q)) return { schemaVersion: 'chat-plan.v2', calls: [], decline: 'out_of_scope' };
  const period = /\blast (\d{1,3}) days?\b/.exec(q);
  const days = period ? Math.min(366, Math.max(1, Number(period[1]))) : /\b(this|last|past) week\b/.test(q) ? 7 : /\b(this|last|past) month\b/.test(q) ? 30 : undefined;
  const within = days ? { days } : {};
  const wanted = /\b(evidence|quotes?|examples?)\b/.test(q);
  const topic = wanted ? ASKED_TOPICS.find(([, words]) => words.test(q))?.[0] : undefined;
  if (topic) calls.push({ tool: 'find_evidence', args: { topic, limit: 3 } });
  else if (/\bcancel/.test(q)) calls.push({ tool: 'find_evidence', args: { topic: 'cancellation', limit: 3 } }, { tool: 'topic_overview', args: { ...within } });
  else if (/\b(increase|increased|rising|grew|this week|trend|emerging)\b/.test(q)) calls.push({ tool: 'compare_windows', args: { days: Math.min(90, days ?? 7) } });
  else if (/\bunresolved\b/.test(q)) calls.push({ tool: 'rate_by_group', args: { metric: 'unresolved_rate', dimension: /\bregion/.test(q) ? 'region' : 'product', ...within } });
  else if (/\bsentiment\b/.test(q)) calls.push({ tool: 'rate_by_group', args: { metric: 'negative_sentiment_rate', dimension: /\bproduct/.test(q) ? 'product' : 'region', ...within } });
  else if (/\b(sales?|upgrade|plan change)\b/.test(q)) calls.push({ tool: 'find_evidence', args: { topic: 'plan_change', field: 'resolution', value: 'unresolved', limit: 3 } });
  else if (/\b(resolution|resolved)\b/.test(q)) calls.push({ tool: 'rate_by_group', args: { metric: 'resolution_rate', dimension: /\bregion/.test(q) ? 'region' : 'product', ...within } });
  else if (!wanted && /\b(topics?|why|reasons?|complain)/.test(q)) calls.push({ tool: 'topic_overview', args: { ...within } });
  else {
    const words = (q.match(/[a-z]{4,}/g) ?? []).filter((w) => !wanted || !/^(show|give|find|evidence|quotes?|examples?|about|with|some|that|from)$/.test(w));
    if (words.length) calls.push({ tool: 'search_transcripts', args: { text: words.slice(0, 2).join(' '), limit: 5 } });
  }
  return { schemaVersion: 'chat-plan.v2', calls };
};

interface MockResult {
  id: string;
  insufficient: boolean;
  facts: Array<{ id: string; dimension: string; subject: string; enoughData: boolean }>;
  trends: Array<{ id: string; verdict: string }>;
  quotes: Array<{ id: string }>;
}

const answer: MockHandler = (data, { fault }) => {
  const { question = '', results = [] } = data as { question?: string; results?: MockResult[] };
  const version = 'chat-answer.v2';
  // A composer that points at a fact, a result and a quote that do not exist.
  if (fault === 'fabricate_evidence') return { schemaVersion: version, claims: [{ type: 'fact', result: 'r1', fact: 'f999' }, { type: 'fact', result: 'r9', fact: 'f1' }, { type: 'quote', evidence: 'e99' }], status: 'answered' };
  const q = question.toLowerCase();
  const claims: Array<Record<string, unknown>> = [];
  for (const r of results.filter((x) => !x.insufficient)) {
    const groups = r.facts.filter((f) => f.dimension !== 'overall' && f.enoughData);
    const named = groups.filter((f) => q.includes(f.subject.toLowerCase()));
    if (named.length === 2) claims.push({ type: 'compare', result: r.id, a: named[0]!.id, b: named[1]!.id });
    else if (named.length) claims.push(...named.map((f) => ({ type: 'fact', result: r.id, fact: f.id })));
    else if (groups.length >= 2) claims.push({ type: 'rank', result: r.id, order: /\b(lowest|least|fewest|worst resolution)\b/.test(q) ? 'lowest' : 'highest' });
    if (!named.length) claims.push(...r.facts.slice(0, 4).map((f) => ({ type: 'fact', result: r.id, fact: f.id })));
    claims.push(...r.trends.filter((t) => t.verdict === 'rising' || t.verdict === 'falling').slice(0, 3).map((t) => ({ type: 'trend', result: r.id, trend: t.id })));
    if (r.trends.length && !r.trends.some((t) => t.verdict === 'rising' || t.verdict === 'falling')) claims.push(...r.trends.slice(0, 2).map((t) => ({ type: 'trend', result: r.id, trend: t.id })));
    claims.push(...r.quotes.slice(0, 2).map((e) => ({ type: 'quote', evidence: e.id })));
  }
  return { schemaVersion: version, claims: claims.slice(0, 8), status: claims.length ? 'answered' : 'insufficient_evidence' };
};

export const chatMockHandlers: Record<string, MockHandler> = { 'chat.plan': plan, 'chat.answer': answer };
