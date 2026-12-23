import { llmCallRecorder, organizationGate, type PrismaClient } from '@cie/db';
import { allGates, BudgetTracker, countModelCall, guardProvider, MODEL_METRICS, type Budget, type LlmProvider } from '@cie/providers';
import { createEmfMetrics, noMetrics, type MetricEmitter } from '@cie/observability';
import type { FastifyRequest } from 'fastify';
import type { AppConfig } from './config';

let emitter: MetricEmitter | null = null;
/** One emitter per process: chat and action planning add to the same totals. */
export function metricsOf(config: AppConfig): MetricEmitter {
  if (config.metricsEnvironment === null || config.llmProvider === 'mock') return noMetrics;
  emitter ??= createEmfMetrics({ service: 'api', environment: config.metricsEnvironment, always: MODEL_METRICS });
  return emitter;
}

/**
 * The provider for one interactive request: a small budget for the request itself, the
 * organization's spending limits for paid providers, and a ledger row for every attempt.
 */
export function requestProvider(prisma: PrismaClient, config: AppConfig, base: LlmProvider, request: FastifyRequest, organizationId: string, limits: Budget) {
  const budget = new BudgetTracker(limits, config.prices);
  const recorder = llmCallRecorder(prisma, { organizationId, runId: null, id: null }, { prices: config.prices, onLost: (n) => request.log.warn({ count: n }, 'model call records lost') });
  const gate = base.name === 'mock' ? budget : allGates(budget, organizationGate(prisma, { organizationId, provider: base.name, prices: config.prices }));
  const metrics = metricsOf(config);
  const provider = guardProvider(base, {
    gate,
    onCall: (record) => {
      recorder.record(record);
      countModelCall(metrics, record, config.prices);
    },
    retries: { maxAttempts: 2 },
    onFallback: (event) => {
      metrics.count('ModelFallbacks');
      request.log.warn(event, 'model unavailable, fallback used');
    },
    onRefusal: () => metrics.count('BudgetRefusals'),
  });
  return { provider, budget, recorder };
}
