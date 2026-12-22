import { mockHandlers } from '@cie/agents';
import { ACTION_STATUSES, AppError, DecisionBody, IntelligenceQuery, RejectBody, Uuid } from '@cie/contracts';
import { decideAction, generateInsights, getAction, listActions, listInsights, llmCallRecorder, proposeAction, type Decision, type PrismaClient } from '@cie/db';
import { BudgetTracker, createProvider, withBudget, withInstrumentation, withRetries, type LlmProvider } from '@cie/providers';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';
import type { AppConfig } from '../config';

const IdParams = z.object({ id: z.string() });
const ListQuery = z.object({ status: z.enum(ACTION_STATUSES).optional() }).strict();
const idOf = (params: unknown, what: string) => {
  const { id } = IdParams.parse(params);
  if (!Uuid.safeParse(id).success) throw new AppError('not_found', `${what} not found.`);
  return id;
};

export const actionRoutes: FastifyPluginCallback<{ prisma: PrismaClient; config: AppConfig; provider?: LlmProvider; approvalTtlMs?: number }> = (app, { prisma, config, provider: injected, approvalTtlMs }, done) => {
  const read = requirePermission('analysis:read');
  const propose = requirePermission('actions:propose');
  const approve = requirePermission('actions:approve');
  const base = injected ?? createProvider(config.providerConfig, { handlers: mockHandlers });

  app.post('/v1/insights/generate', { preHandler: propose }, async (request) => {
    const s = sessionOf(request);
    return { items: await generateInsights(prisma, s.organizationId, s.userId, IntelligenceQuery.parse(request.body ?? {})) };
  });

  app.get('/v1/insights', { preHandler: read }, async (request) => ({ items: await listInsights(prisma, sessionOf(request).organizationId) }));

  app.post('/v1/insights/:id/propose', { preHandler: propose }, async (request, reply) => {
    const s = sessionOf(request);
    // One planner call (plus one repair) per proposal, whatever the provider.
    const recorder = llmCallRecorder(prisma, { organizationId: s.organizationId, runId: null, id: null }, { prices: config.prices, onLost: (n) => request.log.warn({ count: n }, 'model call records lost') });
    const provider = withRetries(withBudget(withInstrumentation(base, recorder.record), new BudgetTracker({ maxRequests: 3, maxInputTokens: 20_000, maxOutputTokens: 2_000 }, config.prices)), { maxAttempts: 2 });
    const action = await proposeAction(prisma, s.organizationId, s.userId, idOf(request.params, 'Insight'), provider, { ttlMs: approvalTtlMs }).finally(() => recorder.flush());
    reply.code(201);
    return action;
  });

  app.get('/v1/actions', { preHandler: read }, async (request) => ({ items: await listActions(prisma, sessionOf(request).organizationId, ListQuery.parse(request.query).status) }));

  app.get('/v1/actions/:id', { preHandler: read }, async (request) => {
    const action = await getAction(prisma, sessionOf(request).organizationId, idOf(request.params, 'Action'));
    if (!action) throw new AppError('not_found', 'Action not found.');
    return action;
  });

  const decide = (decision: Decision) => async (request: FastifyRequest) => {
    const s = sessionOf(request);
    const note = decision === 'reject' ? RejectBody.parse(request.body ?? {}).note : DecisionBody.parse(request.body ?? {}).note;
    return decideAction(prisma, s.organizationId, s.userId, idOf(request.params, 'Action'), decision, note);
  };
  app.post('/v1/actions/:id/approve', { preHandler: approve }, decide('approve'));
  app.post('/v1/actions/:id/reject', { preHandler: approve }, decide('reject'));
  app.post('/v1/actions/:id/cancel', { preHandler: approve }, decide('cancel'));
  app.post('/v1/actions/:id/retry', { preHandler: approve }, decide('retry'));
  done();
};
