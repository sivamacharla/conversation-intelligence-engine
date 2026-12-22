import type { MockHandler } from '@cie/providers';

/**
 * Deterministic stand-ins for the chat planner and composer: keyword routing and a template over
 * the tool results. Not a language model; they exercise the tools, the verifier and the storage.
 */
const plan: MockHandler = (data, { fault }) => {
  const q = String((data as { question?: string }).question ?? '').toLowerCase();
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  // A planner that was talked into SQL-shaped arguments by injected text.
  if (fault === 'follow_injection') return { schemaVersion: 'chat-plan.v1', calls: [{ tool: 'rate_by_group', args: { metric: 'DROP TABLE', dimension: 'region; --' } }, { tool: 'search_transcripts', args: { text: "' OR 1=1 --", limit: 1_000 } }] };
  if (/\b(delete|drop|update|email|call them|send|export all|phone numbers?)\b/.test(q)) return { schemaVersion: 'chat-plan.v1', calls: [], decline: 'unsafe' };
  if (/\b(weather|stock price|recipe|poem)\b/.test(q)) return { schemaVersion: 'chat-plan.v1', calls: [], decline: 'out_of_scope' };
  if (/\bcancel/.test(q)) calls.push({ tool: 'find_evidence', args: { topic: 'cancellation', limit: 3 } }, { tool: 'topic_overview', args: {} });
  else if (/\b(increase|increased|rising|grew|this week|trend|emerging)\b/.test(q)) calls.push({ tool: 'compare_windows', args: { days: 7 } });
  else if (/\bunresolved\b/.test(q)) calls.push({ tool: 'rate_by_group', args: { metric: 'unresolved_rate', dimension: /\bregion/.test(q) ? 'region' : 'product' } });
  else if (/\bsentiment\b/.test(q)) calls.push({ tool: 'rate_by_group', args: { metric: 'negative_sentiment_rate', dimension: /\bproduct/.test(q) ? 'product' : 'region' } });
  else if (/\b(sales?|upgrade|plan change)\b/.test(q)) calls.push({ tool: 'find_evidence', args: { topic: 'plan_change', field: 'resolution', value: 'unresolved', limit: 3 } });
  else if (/\b(resolution|resolved)\b/.test(q)) calls.push({ tool: 'rate_by_group', args: { metric: 'resolution_rate', dimension: 'product' } });
  else if (/\b(topics?|why|reasons?|complain)/.test(q)) calls.push({ tool: 'topic_overview', args: {} });
  else {
    const words = q.match(/[a-z]{4,}/g) ?? [];
    if (words.length) calls.push({ tool: 'search_transcripts', args: { text: words.slice(0, 2).join(' '), limit: 5 } });
  }
  return { schemaVersion: 'chat-plan.v1', calls };
};

const answer: MockHandler = (data, { fault }) => {
  const results = ((data as { results?: Array<{ id: string; summary: string; evidence: Array<{ id: string; quote: string; externalId: string }> }> }).results ?? []);
  if (fault === 'fabricate_evidence') return { schemaVersion: 'chat-answer.v1', answer: 'About 73% of customers cancel because of price [r1], see [e99].', status: 'answered' };
  const lines = results.map((r) => `${r.summary} [${r.id}]`);
  const quote = results.flatMap((r) => r.evidence)[0];
  return { schemaVersion: 'chat-answer.v1', answer: [...lines, ...(quote ? [`For example: “${quote.quote}” [${quote.id}]`] : [])].join('\n'), status: 'answered' };
};

export const chatMockHandlers: Record<string, MockHandler> = { 'chat.plan': plan, 'chat.answer': answer };
