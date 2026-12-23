import { costOf, type PriceTable } from './budget';
import type { LlmCallRecord } from './instrument';

/** What a metric sink must offer; @cie/observability's MetricEmitter does. */
interface Counter {
  count(name: string, value?: number): void;
}

/** Totals that exist from the first minute on, so an alarm on them never waits for data. */
export const MODEL_METRICS = ['ModelCalls', 'ModelErrors', 'ModelTimeouts', 'ModelRateLimited', 'ModelRefusals', 'ModelInputTokens', 'ModelOutputTokens', 'ModelCostMicroUsd', 'ModelUnpricedCalls', 'BudgetRefusals', 'ModelFallbacks'] as const;

/** Counts one call to a paid model for the operators' alarms: how many, how they failed, what they cost. The mock is not worth a metric. */
export function countModelCall(metrics: Counter, record: LlmCallRecord, prices: PriceTable): void {
  if (record.provider === 'mock') return;
  metrics.count('ModelCalls');
  metrics.count('ModelInputTokens', record.inputTokens);
  metrics.count('ModelOutputTokens', record.outputTokens);
  if (record.status === 'failed') {
    metrics.count(record.errorKind === 'refused' ? 'ModelRefusals' : 'ModelErrors');
    if (record.errorKind === 'timeout') metrics.count('ModelTimeouts');
    if (record.errorKind === 'rate_limited') metrics.count('ModelRateLimited');
  }
  const cost = costOf(prices, record.model, record);
  // Millionths of a dollar: a call costs far less than a cent.
  if (cost === null) metrics.count('ModelUnpricedCalls');
  else metrics.count('ModelCostMicroUsd', Math.round(cost * 1e6));
}
