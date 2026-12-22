import { llmCallRecorder, organizationGate, type PrismaClient } from '@cie/db';
import { allGates, BudgetTracker, mapModels, withBudget, withInstrumentation, withRetries, type Budget, type LlmProvider } from '@cie/providers';
import type { FastifyRequest } from 'fastify';
import type { AppConfig } from './config';

/**
 * The provider for one interactive request: a small budget for the request itself, the
 * organization's spending limits for paid providers, and a ledger row for every attempt.
 */
export function requestProvider(prisma: PrismaClient, config: AppConfig, base: LlmProvider, request: FastifyRequest, organizationId: string, limits: Budget) {
  const budget = new BudgetTracker(limits, config.prices);
  const recorder = llmCallRecorder(prisma, { organizationId, runId: null, id: null }, { prices: config.prices, onLost: (n) => request.log.warn({ count: n }, 'model call records lost') });
  const gate = base.name === 'mock' ? budget : allGates(budget, organizationGate(prisma, { organizationId, provider: base.name, prices: config.prices }));
  const provider = withRetries(mapModels(base, (p) => withBudget(withInstrumentation(p, recorder.record), gate)), { maxAttempts: 2 });
  return { provider, budget, recorder };
}
