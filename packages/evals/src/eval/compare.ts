import { type LlmProvider, type PriceTable, BudgetTracker, costOf, ProviderError, withBudget } from '@cie/providers';
import { GOLD_TAXONOMY, goldView, loadGold, runGoldEval, type GoldManifest, type GoldReport } from './gold';

/** Worst case per case: extraction and critic, one repair and one retry each, at full output length. */
const CALLS_PER_CASE = 8;
const OUTPUT_PER_CALL = 2_000;

export interface Approval {
  /** The most this comparison may cost in total, in USD, stated by the person running it. */
  maxCostUsd: number;
}

/** What a comparison could cost at most, from the configured prices. Throws when a price is missing. */
export function estimateCost(path: string, providers: readonly LlmProvider[], prices: PriceTable): number {
  const input = loadGold(path).reduce((n, c) => n + Math.ceil((goldView(c).segments.reduce((m, s) => m + s.text.length + 80, 0) + JSON.stringify(GOLD_TAXONOMY).length + 3_000) / 3), 0);
  return providers
    .filter((p) => p.name !== 'mock')
    .reduce((sum, p) => {
      const cost = costOf(prices, p.model, { inputTokens: input * CALLS_PER_CASE, outputTokens: loadGold(path).length * CALLS_PER_CASE * OUTPUT_PER_CALL });
      if (cost === null) throw new Error(`No price is configured for ${p.model} (LLM_PRICES), so its cost cannot be limited.`);
      return sum + cost;
    }, 0);
}

export interface Comparison {
  set: string;
  approvedUsd: number | null;
  spentUsd: number;
  results: Array<{ provider: string; model: string; report: GoldReport | null; stopped: string | null; costUsd: number }>;
}

/**
 * Runs the same cases through several providers, one after the other, under one shared spending cap.
 * Paid providers run only with an approval; the cap is enforced before every call, and when it is
 * reached the provider's result is reported as stopped, never filled in from another.
 */
export async function compareModels(options: { path: string; manifest: GoldManifest; providers: LlmProvider[]; prices: PriceTable; approval: Approval | null }): Promise<Comparison> {
  const { path, manifest, providers, prices, approval } = options;
  const paid = providers.filter((p) => p.name !== 'mock');
  if (paid.length && (!approval || !(approval.maxCostUsd > 0) || !Number.isFinite(approval.maxCostUsd))) throw new Error('Paid providers need an approved spending limit: pass --approve-spend-usd with the most this run may cost.');
  estimateCost(path, providers, prices);
  let left = approval?.maxCostUsd ?? 0;
  const results: Comparison['results'] = [];
  for (const provider of providers) {
    if (provider.name === 'mock') {
      results.push({ provider: provider.name, model: provider.model, report: await runGoldEval({ path, manifest, provider }), stopped: null, costUsd: 0 });
      continue;
    }
    const tracker = new BudgetTracker({ maxRequests: 100_000, maxInputTokens: 1e9, maxOutputTokens: 1e9, maxCostUsd: Math.max(0, left) }, prices);
    let report: GoldReport | null = null;
    let stopped: string | null = null;
    try {
      report = await runGoldEval({ path, manifest, provider: withBudget(provider, tracker) });
      report.usage.costUsd = tracker.used.costUsd;
    } catch (error) {
      stopped = error instanceof ProviderError ? error.kind : 'failed';
    }
    const spent = tracker.used.costUsd ?? 0;
    left -= spent;
    results.push({ provider: provider.name, model: provider.model, report, stopped, costUsd: spent });
  }
  return { set: manifest.version, approvedUsd: approval?.maxCostUsd ?? null, spentUsd: results.reduce((n, r) => n + r.costUsd, 0), results };
}
