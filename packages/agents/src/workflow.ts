import { discoveryAgent, discoveryView, mergeProposals, type DiscoveryResult, type ProposedTopic } from './agents/discovery';
import { aggregate, type AnalysisSummary, type ConversationMeta } from './aggregate';
import { extractWithCritic, type ExtractionRecord } from './loop';
import { runAgent, type AgentContext } from './runtime/agent';
import { stratifiedSample, type StratumReport } from './sampling';
import { UNKNOWN_TOPIC, type ConversationView, type TaxonomyTopic } from './schemas';

export const DISCOVERY_CHUNK = 25;

export interface AnalysisOptions {
  sampleSize?: number;
  maxTopics?: number;
  criticRounds?: number;
  seed?: number;
  /** Conversations extracted at once (bounded 1-16). */
  concurrency?: number;
  /** Skip discovery and use this taxonomy. */
  taxonomy?: TaxonomyTopic[];
}

export const stratumOf = (c: Pick<ConversationView, 'product' | 'region' | 'startedAt'>) => `${c.product ?? 'unknown'}|${c.region ?? 'unknown'}|${c.startedAt.slice(0, 7)}`;

export interface DiscoveryOutcome {
  topics: ProposedTopic[];
  taxonomy: TaxonomyTopic[];
  sampleIds: string[];
  /** Sampled conversations left out because they had no customer or agent text. */
  excludedFromSample: number;
  strata: StratumReport[];
  /** Share of sampled conversations cited as evidence by a kept topic. */
  sampleCoverage: number;
  modelCalls: number;
}

/** Proposes topics for an already-drawn sample, chunk by chunk, and merges them. Adds the reserved "unclassified" topic. */
export async function proposeTaxonomy(sample: ConversationView[], strata: StratumReport[], ctx: AgentContext, options: AnalysisOptions = {}): Promise<DiscoveryOutcome> {
  const maxTopics = options.maxTopics ?? 12;
  const results: DiscoveryResult[] = [];
  let calls = 0;
  // Conversations with no customer or agent text (system-only, empty) cannot inform topics.
  const usable = sample.map((c) => ({ c, view: discoveryView(c.segments) })).filter((x) => x.view.length > 0);
  for (let i = 0; i < usable.length; i += DISCOVERY_CHUNK) {
    const chunk = usable.slice(i, i + DISCOVERY_CHUNK);
    const outcome = await runAgent(
      discoveryAgent,
      { conversations: chunk.map(({ c, view }) => ({ id: c.id, product: c.product, region: c.region, segments: view })), maxTopics },
      ctx,
    );
    calls += outcome.calls;
    results.push(outcome.result);
  }
  const topics = mergeProposals(results, maxTopics);
  const covered = new Set(topics.flatMap((t) => t.evidence.map((e) => e.conversationId)));
  return {
    topics,
    taxonomy: [...topics.map(({ key, label, description }) => ({ key, label, description })), { key: UNKNOWN_TOPIC, label: 'Unclassified', description: 'Did not fit any topic in this taxonomy.' }],
    sampleIds: sample.map((c) => c.id),
    excludedFromSample: sample.length - usable.length,
    strata,
    sampleCoverage: sample.length ? sample.filter((c) => covered.has(c.id)).length / sample.length : 0,
    modelCalls: calls,
  };
}

/** Stage 1: draw a stratified sample, then propose a taxonomy from it. */
export async function discoverTaxonomy(conversations: ConversationView[], ctx: AgentContext, options: AnalysisOptions = {}): Promise<DiscoveryOutcome> {
  const { sample, strata } = stratifiedSample(conversations, options.sampleSize ?? 60, stratumOf, options.seed ?? 1);
  return proposeTaxonomy(sample, strata, ctx, options);
}

/** Characters of one conversation sent to extraction. Longer ones keep their start and end. */
export const EXTRACTION_MAX_CHARS = 24_000;

/**
 * Fits a conversation into the extraction budget by keeping whole segments from the start (two
 * thirds of the budget) and from the end (one third). Evidence offsets stay valid because segments
 * are never cut. Returns whether anything was left out.
 */
export function fitConversation(c: ConversationView, maxChars = EXTRACTION_MAX_CHARS): { view: ConversationView; truncated: boolean } {
  const total = c.segments.reduce((n, s) => n + s.text.length, 0);
  if (total <= maxChars) return { view: c, truncated: false };
  const head: typeof c.segments = [];
  let used = 0;
  for (const s of c.segments) {
    if (used + s.text.length > (maxChars * 2) / 3) break;
    head.push(s);
    used += s.text.length;
  }
  const tail: typeof c.segments = [];
  for (let i = c.segments.length - 1; i >= head.length; i--) {
    const s = c.segments[i]!;
    if (used + s.text.length > maxChars) break;
    tail.unshift(s);
    used += s.text.length;
  }
  const segments = [...head, ...tail];
  // A single segment longer than the budget still has to go somewhere: keep the first one.
  return { view: { ...c, segments: segments.length ? segments : c.segments.slice(0, 1) }, truncated: true };
}

/** Runs `fn` over items with at most `limit` in flight, keeping order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

export interface AnalysisResult {
  discovery: DiscoveryOutcome | null;
  taxonomy: TaxonomyTopic[];
  extractions: ExtractionRecord[];
  failures: Array<{ conversationId: string; error: string }>;
  summary: AnalysisSummary;
}

/**
 * The whole workflow in one process: discovery, then the generator-critic loop per conversation,
 * then aggregation. The worker runs the same stages as durable tasks; this form is for evals,
 * tests and small local runs.
 */
export async function analyzeConversations(conversations: ConversationView[], ctx: AgentContext, options: AnalysisOptions = {}): Promise<AnalysisResult> {
  const discovery = options.taxonomy ? null : await discoverTaxonomy(conversations, ctx, options);
  const taxonomy = options.taxonomy ?? discovery!.taxonomy;
  const failures: AnalysisResult['failures'] = [];
  const records = await mapLimit(conversations, Math.min(16, Math.max(1, options.concurrency ?? 4)), async (c) => {
    try {
      const { view, truncated } = fitConversation(c);
      const record = await extractWithCritic(view, taxonomy, ctx, { maxRounds: options.criticRounds ?? 1 });
      if (truncated) record.flags.push('transcript_truncated');
      return record;
    } catch (error) {
      failures.push({ conversationId: c.id, error: error instanceof Error ? ((error as { kind?: string }).kind ?? error.name) : 'error' });
      return null;
    }
  });
  const extractions = records.filter((r): r is ExtractionRecord => r !== null);
  const meta: ConversationMeta[] = conversations.map((c) => ({ conversationId: c.id, startedAt: c.startedAt, product: c.product, region: c.region }));
  return { discovery, taxonomy, extractions, failures, summary: aggregate(extractions, meta, taxonomy, { population: conversations.length }) };
}
