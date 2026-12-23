import { mockHandlers, promptRegistry } from '@cie/agents';
import { type LlmProvider, type PriceTable, BudgetTracker, costOf, mapModels, MockProvider, outputAllowance, ProviderError, reservationTokens, withBudget, type RoutedProvider } from '@cie/providers';
import { createHash } from 'node:crypto';
import { GOLD_EVAL_VERSION, GOLD_TAXONOMY, loadGold, pickCases, runGoldEval, type CaseRun, type GoldManifest, type GoldReport } from './gold';

/**
 * The most calls one case can make: extraction and critic, once more after the critic's objections,
 * each with one repair, and each call tried three times.
 */
const MAX_CALLS_PER_CASE = 4 * 2 * 3;

export interface Approval {
  /** The most this comparison may cost in total, in USD, stated by the person running it. */
  maxCostUsd: number;
}

export interface CostEstimate {
  /** Every call answered the first time, but each one writing as much as it may, thinking included. */
  typicalUsd: number;
  /** Every case takes every repair, round and retry. Not a forecast: the limit that cannot be passed without the cap. */
  worstUsd: number;
}

/**
 * What a comparison could cost, from the configured prices. The requests are the real ones: the mock
 * makes them, and they are counted with the same dense estimate that reserves money. Throws when a
 * price is missing.
 */
export async function estimateCost(path: string, providers: readonly LlmProvider[], prices: PriceTable, limit?: number): Promise<CostEstimate> {
  const requests: Array<{ route: string; purpose: string; inputTokens: number; maxOutputTokens: number }> = [];
  const mock = new MockProvider({ handlers: mockHandlers });
  const recording: LlmProvider = { name: mock.name, model: mock.model, generate: (r) => (requests.push({ route: r.route ?? r.purpose, purpose: r.purpose, inputTokens: reservationTokens(r), maxOutputTokens: r.maxOutputTokens }), mock.generate(r)) };
  await runGoldEval({ path, limit, provider: recording });
  const cases = pickCases(loadGold(path), limit).length;
  const total: CostEstimate = { typicalUsd: 0, worstUsd: 0 };
  for (const p of providers) {
    if (p.name === 'mock') continue;
    // Each call at the price of the model it goes to, with everything that model may write, thinking included.
    const costs = requests.map((r) => {
      const model = (p as Partial<RoutedProvider>).routes?.get(r.route) ?? (p as Partial<RoutedProvider>).routes?.get(r.purpose) ?? p;
      const c = costOf(prices, model.model, { inputTokens: r.inputTokens, outputTokens: outputAllowance(model, r) });
      if (c === null) throw new Error(`No price is configured for ${model.model} (LLM_PRICES), so its cost cannot be limited.`);
      return c;
    });
    total.typicalUsd += costs.reduce((n, c) => n + c, 0);
    total.worstUsd += cases * MAX_CALLS_PER_CASE * Math.max(...costs);
  }
  return total;
}

export interface Comparison {
  set: string;
  approvedUsd: number | null;
  spentUsd: number;
  results: Array<{ provider: string; model: string; /** The model that reviews, when it is another one. */ critic: string | null; report: GoldReport | null; stopped: string | null; costUsd: number; /** Cases answered by this run and by earlier ones. */ ran: number; reused: number }>;
}

/** Where a run keeps its answers, so that one that stops (limit, crash, network) is continued instead of paid for again. */
export interface RunStore {
  load(key: string): Map<string, CaseRun>;
  append(key: string, run: CaseRun): void;
}

/** Answers may be reused only for the same models and settings, cases, prompts, topics and scoring version. */
export function runKey(provider: LlmProvider, manifest: GoldManifest): string {
  const routes = [...((provider as Partial<RoutedProvider>).routes ?? [])].map(([purpose, p]) => [purpose, p.model, p.settings]);
  const content = JSON.stringify([GOLD_EVAL_VERSION, provider.name, provider.model, provider.settings, routes, manifest.sha256, promptRegistry(), GOLD_TAXONOMY]);
  return `${manifest.version}-${provider.name}-${provider.model.replace(/[^A-Za-z0-9.-]+/g, '_').slice(0, 60)}-${createHash('sha256').update(content).digest('hex').slice(0, 12)}`;
}

/**
 * Runs the same cases through several providers, one after the other, under one shared spending cap.
 * Paid providers run only with an approval; the cap is enforced before every call, and when it is
 * reached the provider's result is reported as stopped, never filled in from another. A case the
 * model cannot answer counts as wrong and does not end the run.
 */
export async function compareModels(options: { path: string; manifest: GoldManifest; providers: LlmProvider[]; prices: PriceTable; approval: Approval | null; limit?: number; store?: RunStore }): Promise<Comparison> {
  const { path, manifest, providers, prices, approval, limit, store } = options;
  const paid = providers.filter((p) => p.name !== 'mock');
  if (paid.length && (!approval || !(approval.maxCostUsd > 0) || !Number.isFinite(approval.maxCostUsd))) throw new Error('Paid providers need an approved spending limit: pass --approve-spend-usd with the most this run may cost.');
  await estimateCost(path, providers, prices, limit);
  let left = approval?.maxCostUsd ?? 0;
  const results: Comparison['results'] = [];
  for (const provider of providers) {
    if (provider.name === 'mock') {
      const report = await runGoldEval({ path, manifest, provider, limit });
      results.push({ provider: provider.name, model: provider.model, critic: null, report, stopped: null, costUsd: 0, ran: report.cases.length, reused: 0 });
      continue;
    }
    const tracker = new BudgetTracker({ maxRequests: 100_000, maxInputTokens: 1e9, maxOutputTokens: 1e9, maxCostUsd: Math.max(0, left) }, prices);
    const key = runKey(provider, manifest);
    // A case that failed for a passing reason is worth another try; an answer is not asked for twice.
    const done = new Map([...(store?.load(key) ?? [])].filter(([, r]) => r.record !== null));
    let ran = 0;
    let report: GoldReport | null = null;
    let stopped: string | null = null;
    try {
      report = await runGoldEval({
        path,
        manifest,
        limit,
        provider: mapModels(provider, (p) => withBudget(p, tracker)),
        done,
        onCase: (run) => {
          ran++;
          store?.append(key, run);
        },
      });
      report.usage.costUsd = tracker.used.costUsd;
    } catch (error) {
      stopped = error instanceof ProviderError ? error.kind : 'failed';
    }
    // A cost that is not known counts as everything that was left (fail closed).
    const spent = tracker.used.costUsd ?? Math.max(0, left);
    left -= spent;
    results.push({ provider: provider.name, model: provider.model, critic: (provider as Partial<RoutedProvider>).routes?.get('critic.review')?.model ?? null, report, stopped, costUsd: spent, ran, reused: done.size });
  }
  return { set: manifest.version, approvedUsd: approval?.maxCostUsd ?? null, spentUsd: results.reduce((n, r) => n + r.costUsd, 0), results };
}
