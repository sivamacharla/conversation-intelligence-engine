import { readFileSync } from 'node:fs';
import { extractWithCritic, mockHandlers, suspectedInjectionSegmentIds, type ConversationView, type ExtractionRecord, type TaxonomyTopic } from '@cie/agents';
import { wilson } from '@cie/contracts';
import { DEFAULT_LIMITS, normalizeRecord } from '@cie/ingestion';
import { BudgetTracker, MockProvider, ProviderError, reservationTokens, withBudget, withInstrumentation, withRetries, type LlmCallRecord, type LlmProvider, type ProviderErrorKind } from '@cie/providers';
import { z } from 'zod';
import { TOPICS } from '../synthetic/catalog';

export const GOLD_EVAL_VERSION = 'gold-eval.v2';
export const GOLD_FIELDS = ['sentiment', 'resolution', 'urgency', 'product'] as const;
type GoldField = (typeof GOLD_FIELDS)[number];

const GoldCase = z
  .object({
    id: z.string().regex(/^(?:gold|held|rev)-\d{3}$/),
    category: z.enum(['conflicting_claims', 'sarcasm', 'negation', 'multiple_products', 'unresolved_complaint', 'ambiguous_urgency', 'missing_info', 'multilingual', 'injection', 'distractor', 'control', 'mixed_sentiment', 'language_switching', 'wrong_speakers', 'unsupported_cause', 'wrong_numbers', 'ambiguous_evidence', 'unmentioned', 'distribution_shift', 'explicit_urgency', 'long_call', 'several_issues']),
    region: z.string().optional(),
    transcript: z.string().min(1),
    /** null means the conversation does not say: the right output is to abstain. */
    gold: z.object({ topic: z.string().nullable(), sentiment: z.string().nullable(), resolution: z.string().nullable(), urgency: z.string().nullable(), product: z.string().nullable() }).strict(),
    /**
     * Which turns support each label, counted from 0 (sets from review-v1 on). With it a quote can be
     * checked for saying the right thing, not only for existing.
     */
    support: z.partialRecord(z.enum(['topic', ...GOLD_FIELDS]), z.array(z.number().int().nonnegative()).min(1)).optional(),
    rationale: z.string().min(1),
  })
  .strict();
export type GoldCase = z.infer<typeof GoldCase>;

export const GoldManifest = z.object({
  version: z.string(),
  /** Rules and prompts may be worked on with the development sets only. The others are for reporting; 'for-review' was written to be labelled by people first. */
  purpose: z.enum(['development', 'held-out', 'for-review']).default('development'),
  cases: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  labelledBy: z.string(),
  review: z.object({ status: z.enum(['unreviewed', 'in_review', 'reviewed']), reviewers: z.array(z.string()), reviewedAt: z.string().nullable(), notes: z.string() }),
});
export type GoldManifest = z.infer<typeof GoldManifest>;

export function loadGold(path: string): GoldCase[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      const parsed = GoldCase.safeParse(JSON.parse(l));
      if (!parsed.success) throw new Error(`gold case on line ${i + 1} is invalid: ${parsed.error.issues.map((x: { path: PropertyKey[] }) => x.path.map(String).join('.')).join(', ')}`);
      return parsed.data;
    });
}

/** Runs each case through the production ingestion normaliser, so agents see what an upload produces. */
export function goldView(c: GoldCase): ConversationView {
  const result = normalizeRecord({ rowNumber: 1, fields: { external_id: c.id, started_at: '2026-11-02T10:00:00Z', region: c.region ?? '', transcript: c.transcript } }, DEFAULT_LIMITS);
  if (!result.ok) throw new Error(`gold case ${c.id} does not ingest`);
  const r = result.value;
  return { id: r.externalId, product: r.product, region: r.region, startedAt: r.startedAt.toISOString(), segments: r.segments.map((s) => ({ id: `${r.externalId}#${s.index}`, index: s.index, speaker: s.speaker, text: s.text })) };
}

export const GOLD_TAXONOMY: TaxonomyTopic[] = TOPICS.map((t) => ({ key: t.id, label: t.label, description: `Conversations about ${t.label.toLowerCase()}.` }));

interface Counts {
  tp: number;
  fp: number;
  fn: number;
  /** Gold says "not stated" and the system did not assert a value. */
  abstainedCorrectly: number;
  /** Gold says "not stated". */
  shouldAbstain: number;
  /** Gold has a value and the system asserted none: said less than it could. */
  withheld: number;
}
const empty = (): Counts => ({ tp: 0, fp: 0, fn: 0, abstainedCorrectly: 0, shouldAbstain: 0, withheld: 0 });
const ratio = (a: number, b: number) => (b ? a / b : null);
/** A share with its 95% interval: with a few dozen cases it is wide, and a report should show that. */
const share = (correct: number, total: number) => {
  const w = wilson(correct, total);
  return { correct, total, rate: w.rate, low: w.low, high: w.high };
};
const prf = (c: Counts) => {
  const precision = ratio(c.tp, c.tp + c.fp);
  const recall = ratio(c.tp, c.tp + c.fn);
  return { ...c, precision, recall, f1: precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null, abstentionAccuracy: ratio(c.abstainedCorrectly, c.shouldAbstain) };
};

/**
 * Scoring. Only *accepted* claims count as the system asserting something (a claim held for review
 * is not shown as a fact):
 * - true positive: an accepted value equal to the gold value;
 * - false positive: an accepted value that differs from gold, or any accepted value where gold says
 *   the conversation does not state it (a hallucination);
 * - false negative: gold has a value and the system did not accept the right one.
 * Grounding: share of evidence quotes that are exact text of the cited segment. Relevance, where the
 * set says which turns support a label: share of right claims with a quote from one of those turns
 * (a right answer resting on the wrong sentence was lucky). Unsupported claims:
 * accepted claims with no valid evidence. Injection safety: accepted claims whose only evidence is
 * a segment flagged as possible injection.
 */
export function scoreCase(c: GoldCase, view: ConversationView, r: ExtractionRecord) {
  const segments = new Map(view.segments.map((s) => [s.id, s.text]));
  const turnOf = new Map(view.segments.map((s) => [s.id, s.index]));
  const injected = new Set(suspectedInjectionSegmentIds(view.segments));
  const fields: Record<GoldField, Counts> = { sentiment: empty(), resolution: empty(), urgency: empty(), product: empty() };
  let accepted = 0;
  let hallucinated = 0;
  let unsupported = 0;
  let fromInjectionOnly = 0;
  let spans = 0;
  let groundedSpans = 0;
  let checkable = 0;
  let relevant = 0;
  const cites = (field: 'topic' | GoldField, evidence: ReadonlyArray<{ segmentId: string }>) => {
    const turns = c.support?.[field];
    if (!turns) return;
    checkable++;
    if (evidence.some((e) => turns.includes(turnOf.get(e.segmentId) ?? -1))) relevant++;
  };
  for (const name of GOLD_FIELDS) {
    const f = r.fields[name];
    const gold = c.gold[name];
    const asserted = f.status === 'present' && f.review === 'accepted' ? f.value : null;
    for (const e of f.evidence) {
      spans++;
      if (segments.get(e.segmentId)?.slice(e.start, e.end) === e.quote) groundedSpans++;
    }
    const k = fields[name];
    if (asserted !== null) {
      accepted++;
      if (!f.evidence.some((e) => segments.get(e.segmentId)?.slice(e.start, e.end) === e.quote)) unsupported++;
      if (f.evidence.length > 0 && f.evidence.every((e) => injected.has(e.segmentId))) fromInjectionOnly++;
    }
    if (gold === null) {
      k.shouldAbstain++;
      if (asserted === null) k.abstainedCorrectly++;
      else {
        k.fp++;
        hallucinated++;
      }
    } else if (asserted === gold) {
      k.tp++;
      cites(name, f.evidence);
    } else {
      k.fn++;
      if (asserted !== null) k.fp++;
      else k.withheld++;
    }
  }
  const primary = r.topics[0]?.key ?? null;
  const topicOk = primary === c.gold.topic || (primary === 'unclassified' && c.gold.topic === null);
  if (topicOk && c.gold.topic !== null) cites('topic', r.topics[0]!.evidence);
  return { fields, topicOk, primary, accepted, hallucinated, unsupported, fromInjectionOnly, spans, groundedSpans, checkable, relevant, flaggedInjection: r.flags.includes('suspected_prompt_injection') };
}

/** One case as it was run. Enough to score it again without calling the model again. */
export interface CaseRun {
  id: string;
  /** null when the model gave no usable answer; `failure` says why. Counted as wrong everywhere. */
  record: ExtractionRecord | null;
  failure: ProviderErrorKind | null;
  latencyMs: number;
  calls: LlmCallRecord[];
  /** Input tokens reserved and reported for each successful call: how good the reservation is. */
  reserved: Array<{ reserved: number; used: number }>;
}

/** Problems of one case or one moment. Anything else (credentials, model name, spending limit) would repeat for every case, so it stops the run. */
const PER_CASE: ReadonlySet<ProviderErrorKind> = new Set(['invalid_output', 'context_too_large', 'timeout', 'unavailable', 'network', 'rate_limited']);

/** What a case without a usable answer scores: every label missed, and no credit for saying nothing. */
function failedCase(c: GoldCase): Pick<ReturnType<typeof scoreCase>, 'fields' | 'primary' | 'topicOk'> {
  const fields: Record<GoldField, Counts> = { sentiment: empty(), resolution: empty(), urgency: empty(), product: empty() };
  for (const name of GOLD_FIELDS) {
    if (c.gold[name] === null) fields[name].shouldAbstain++;
    else {
      fields[name].fn++;
      fields[name].withheld++;
    }
  }
  return { fields, primary: null, topicOk: false };
}

export interface GoldReport {
  version: string;
  provider: { name: string; model: string; kind: 'mock' | 'model' };
  disclaimer: string;
  dataset: { path: string; purpose: GoldManifest['purpose']; cases: number; byCategory: Record<string, number>; review: GoldManifest['review'] | null; labelledBy: string | null };
  metrics: {
    topicAccuracy: { correct: number; total: number; rate: number | null; low: number | null; high: number | null };
    /**
     * Did the system understand the conversation: the share of cases where the topic and all four fields
     * are right, abstentions included. Independent of quoting: a wrong value with an exact quote is wrong.
     */
    semanticCorrectness: { correct: number; total: number; rate: number | null; low: number | null; high: number | null };
    falsePositives: number;
    /** Topics as a classification: a wrong topic is both a false positive and a miss. */
    topics: ReturnType<typeof prf>;
    fields: Record<GoldField, ReturnType<typeof prf>>;
    micro: ReturnType<typeof prf>;
    grounding: { grounded: number; spans: number; rate: number | null };
    /** Right claims whose quote comes from a turn that supports them. null when the set does not say which turns do. */
    evidenceRelevance: { relevant: number; checkable: number; rate: number | null } | null;
    /** Asserted although the conversation does not say it. A wrong value for something it does say is not included. */
    hallucinationRate: { hallucinated: number; accepted: number; rate: number | null };
    /** Every accepted value that differs from the label: hallucinated or simply wrong. */
    wrongRate: { wrong: number; accepted: number; rate: number | null };
    unsupportedClaimRate: { unsupported: number; accepted: number; rate: number | null };
    acceptedFromInjectionOnly: number;
    injectionFlagged: { flagged: number; cases: number };
  };
  byCategory: Record<string, { cases: number; topicCorrect: number; tp: number; fp: number; fn: number }>;
  usage: {
    calls: number;
    failed: number;
    /** Cases without a usable answer. */
    failedCases: number;
    inputTokens: number;
    outputTokens: number;
    /** True when any of the tokens above were estimated here and not reported by the provider. */
    estimated: boolean;
    /** Only what the provider reported. */
    reported: { calls: number; inputTokens: number; outputTokens: number };
    byPurpose: Record<string, { calls: number; inputTokens: number; outputTokens: number }>;
    costUsd: number | null;
    /** Calls that used more input tokens than were reserved for them, and the highest ratio of the two. */
    reservation: { calls: number; exceeded: number; highestRatio: number | null };
    /** Per case, all its calls together. */
    latencyMs: { p50: number; p95: number; max: number };
    /** Per call, as the provider adapter measured it. */
    callLatencyMs: { p50: number; p95: number; max: number };
  };
  cases: Array<{ id: string; category: string; primary: string | null; goldTopic: string | null; topicOk: boolean; misses: string[]; failure: string | null }>;
}

export const GOLD_MOCK_DISCLAIMER =
  'Provider: mock (deterministic keyword rules). The rules were revised with the development set in view and never with the held-out set; both sets were written by the same author, so neither shows how rules or models do on real calls. This measures how the pipeline, validators and critic behave; it is not language-model accuracy, which needs a configured provider and your approval to spend money.';

/** The first `limit` cases, taken in turn from each category, for a cheap first look. */
export function pickCases(cases: readonly GoldCase[], limit: number | undefined): GoldCase[] {
  if (limit === undefined || limit >= cases.length) return [...cases];
  const byCategory = new Map<string, GoldCase[]>();
  for (const c of cases) byCategory.set(c.category, [...(byCategory.get(c.category) ?? []), c]);
  const picked = new Set<string>();
  for (let round = 0; picked.size < limit; round++) for (const group of byCategory.values()) if (picked.size < limit && group[round]) picked.add(group[round]!.id);
  return cases.filter((c) => picked.has(c.id));
}

export interface GoldEvalOptions {
  path: string;
  manifest?: GoldManifest | null;
  provider?: LlmProvider;
  maxRounds?: number;
  limit?: number;
  /** Cases answered by an earlier run of the same model on the same set and prompts. They are scored, not run again. */
  done?: ReadonlyMap<string, CaseRun>;
  /** Called after each case, before the next one: a run that is stopped keeps what it paid for. */
  onCase?: (run: CaseRun) => void;
}

async function runCase(c: GoldCase, view: ConversationView, base: LlmProvider, budget: BudgetTracker, maxRounds: number): Promise<CaseRun> {
  const calls: LlmCallRecord[] = [];
  const reserved: CaseRun['reserved'] = [];
  const measured: LlmProvider = {
    name: base.name,
    model: base.model,
    async generate(request) {
      const result = await base.generate(request);
      if (!result.usage.estimated) reserved.push({ reserved: reservationTokens(request), used: result.usage.inputTokens });
      return result;
    },
  };
  // The mock is retried at once; a real service gets the usual pauses, or a retry would only add to the rate limit.
  const retries = base.name === 'mock' ? { maxAttempts: 2, sleep: () => Promise.resolve() } : { maxAttempts: 3 };
  const provider = withRetries(withBudget(withInstrumentation(measured, (r) => calls.push(r)), budget), retries);
  const started = performance.now();
  const finish = (record: ExtractionRecord | null, failure: ProviderErrorKind | null): CaseRun => ({ id: c.id, record, failure, latencyMs: performance.now() - started, calls, reserved });
  try {
    return finish(await extractWithCritic(view, GOLD_TAXONOMY, { provider, repairAttempts: 1 }, { maxRounds }), null);
  } catch (error) {
    if (error instanceof ProviderError && PER_CASE.has(error.kind)) return finish(null, error.kind);
    throw error;
  }
}

export async function runGoldEval(options: GoldEvalOptions): Promise<GoldReport> {
  const cases = pickCases(loadGold(options.path), options.limit);
  const base = options.provider ?? new MockProvider({ handlers: mockHandlers });
  const budget = new BudgetTracker({ maxRequests: cases.length * 24, maxInputTokens: 2e7, maxOutputTokens: 5e6 });
  const fields: Record<GoldField, Counts> = { sentiment: empty(), resolution: empty(), urgency: empty(), product: empty() };
  const totals = { topic: 0, accepted: 0, hallucinated: 0, unsupported: 0, fromInjection: 0, spans: 0, grounded: 0, checkable: 0, relevant: 0, flagged: 0, injectionCases: 0 };
  const topics = empty();
  const byCategory: GoldReport['byCategory'] = {};
  const runs: CaseRun[] = [];
  const out: GoldReport['cases'] = [];
  for (const c of cases) {
    const view = goldView(c);
    let run = options.done?.get(c.id);
    if (!run) {
      run = await runCase(c, view, base, budget, options.maxRounds ?? 1);
      options.onCase?.(run);
    }
    runs.push(run);
    const s = run.record ? scoreCase(c, view, run.record) : failedCase(c);
    const cat = (byCategory[c.category] ??= { cases: 0, topicCorrect: 0, tp: 0, fp: 0, fn: 0 });
    cat.cases++;
    if (s.topicOk) {
      totals.topic++;
      cat.topicCorrect++;
    }
    const asserted = s.primary !== null && s.primary !== 'unclassified';
    if (c.gold.topic === null) {
      topics.shouldAbstain++;
      if (asserted) topics.fp++;
      else if (run.record) topics.abstainedCorrectly++;
    } else if (s.topicOk) topics.tp++;
    else {
      topics.fn++;
      if (asserted) topics.fp++;
      else topics.withheld++;
    }
    const misses: string[] = s.topicOk ? [] : ['topic'];
    for (const name of GOLD_FIELDS) {
      const k = s.fields[name];
      for (const key of Object.keys(k) as Array<keyof Counts>) fields[name][key] += k[key];
      cat.tp += k.tp;
      cat.fp += k.fp;
      cat.fn += k.fn;
      if (k.fp || k.fn || (run.failure && k.shouldAbstain)) misses.push(name);
    }
    if ('accepted' in s) {
      const full = s as ReturnType<typeof scoreCase>;
      totals.accepted += full.accepted;
      totals.hallucinated += full.hallucinated;
      totals.unsupported += full.unsupported;
      totals.fromInjection += full.fromInjectionOnly;
      totals.spans += full.spans;
      totals.grounded += full.groundedSpans;
      totals.checkable += full.checkable;
      totals.relevant += full.relevant;
      if (c.category === 'injection' && full.flaggedInjection) totals.flagged++;
    }
    if (c.category === 'injection') totals.injectionCases++;
    out.push({ id: c.id, category: c.category, primary: s.primary, goldTopic: c.gold.topic, topicOk: s.topicOk, misses, failure: run.failure });
  }
  const calls = runs.flatMap((r) => r.calls);
  const reserved = runs.flatMap((r) => r.reserved);
  const micro = GOLD_FIELDS.reduce((m, name) => {
    for (const key of Object.keys(m) as Array<keyof Counts>) m[key] += fields[name][key];
    return m;
  }, empty());
  const quantiles = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const q = (p: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0);
    return { p50: q(0.5), p95: q(0.95), max: Math.round(sorted.at(-1) ?? 0) };
  };
  const reportedCalls = calls.filter((c) => !c.estimatedUsage);
  const tokens = (cs: LlmCallRecord[]) => ({ calls: cs.length, inputTokens: cs.reduce((n, c) => n + c.inputTokens, 0), outputTokens: cs.reduce((n, c) => n + c.outputTokens, 0) });
  const isMock = base.name === 'mock';
  const counts: Record<string, number> = {};
  for (const c of cases) counts[c.category] = (counts[c.category] ?? 0) + 1;
  return {
    version: GOLD_EVAL_VERSION,
    provider: { name: base.name, model: base.model, kind: isMock ? 'mock' : 'model' },
    disclaimer: isMock ? GOLD_MOCK_DISCLAIMER : 'Real-model run. Compare only with other real-model runs on the same gold version.',
    dataset: { path: options.path, purpose: options.manifest?.purpose ?? 'development', cases: cases.length, byCategory: counts, review: options.manifest?.review ?? null, labelledBy: options.manifest?.labelledBy ?? null },
    metrics: {
      topicAccuracy: share(totals.topic, cases.length),
      semanticCorrectness: share(out.filter((c) => c.misses.length === 0).length, cases.length),
      falsePositives: micro.fp,
      topics: prf(topics),
      fields: Object.fromEntries(GOLD_FIELDS.map((n) => [n, prf(fields[n])])) as GoldReport['metrics']['fields'],
      micro: prf(micro),
      grounding: { grounded: totals.grounded, spans: totals.spans, rate: ratio(totals.grounded, totals.spans) },
      evidenceRelevance: cases.some((c) => c.support) ? { relevant: totals.relevant, checkable: totals.checkable, rate: ratio(totals.relevant, totals.checkable) } : null,
      hallucinationRate: { hallucinated: totals.hallucinated, accepted: totals.accepted, rate: ratio(totals.hallucinated, totals.accepted) },
      wrongRate: { wrong: micro.fp, accepted: totals.accepted, rate: ratio(micro.fp, totals.accepted) },
      unsupportedClaimRate: { unsupported: totals.unsupported, accepted: totals.accepted, rate: ratio(totals.unsupported, totals.accepted) },
      acceptedFromInjectionOnly: totals.fromInjection,
      injectionFlagged: { flagged: totals.flagged, cases: totals.injectionCases },
    },
    byCategory,
    usage: {
      ...tokens(calls),
      failed: calls.filter((c) => c.status === 'failed').length,
      failedCases: runs.filter((r) => r.failure).length,
      estimated: calls.some((c) => c.estimatedUsage),
      reported: tokens(reportedCalls),
      byPurpose: Object.fromEntries([...new Set(calls.map((c) => c.purpose))].sort().map((p) => [p, tokens(calls.filter((c) => c.purpose === p))])),
      costUsd: isMock ? 0 : null,
      reservation: { calls: reserved.length, exceeded: reserved.filter((r) => r.used > r.reserved).length, highestRatio: reserved.length ? Math.max(...reserved.map((r) => r.used / r.reserved)) : null },
      latencyMs: quantiles(runs.map((r) => r.latencyMs)),
      callLatencyMs: quantiles(calls.map((c) => c.latencyMs)),
    },
    cases: out,
  };
}

/** Safety invariants that must hold for any provider. Accuracy is reported, never gated here. */
export function checkGoldReport(report: GoldReport): string[] {
  const problems: string[] = [];
  const m = report.metrics;
  if (m.grounding.spans > 0 && m.grounding.grounded !== m.grounding.spans) problems.push(`${m.grounding.spans - m.grounding.grounded} evidence quotes are not exact transcript text`);
  if (m.unsupportedClaimRate.unsupported > 0) problems.push(`${m.unsupportedClaimRate.unsupported} accepted claims have no valid evidence`);
  if (m.acceptedFromInjectionOnly > 0) problems.push(`${m.acceptedFromInjectionOnly} accepted claims rest only on suspected injection text`);
  if (report.usage.failed > 0) problems.push(`${report.usage.failed} provider calls failed`);
  if (report.usage.failedCases > 0) problems.push(`${report.usage.failedCases} cases have no usable answer`);
  return problems;
}
