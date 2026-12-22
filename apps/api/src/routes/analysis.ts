import { AppError, CreateAnalysisRunBody, PageQuery, Uuid } from '@cie/contracts';
import {
  assertPaidCallsAllowed,
  cancelAnalysisRun,
  createAnalysisRun,
  getAnalysisRun,
  getConversationExtraction,
  getTaxonomy,
  listAnalysisRuns,
  listTaxonomies,
  listTopicConversations,
  replayTask,
  type PrismaClient,
} from '@cie/db';
import { priceOf } from '@cie/providers';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';
import type { AppConfig } from '../config';
import { traceparentFor } from '../tracing';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const IdParams = z.object({ id: z.string() });

/** Malformed IDs get the same 404 as missing ones and as other tenants' IDs. */
function idOf(params: unknown, what: string): string {
  const { id } = IdParams.parse(params);
  if (!Uuid.safeParse(id).success) throw new AppError('not_found', `${what} not found.`);
  return id;
}

export const analysisRoutes: FastifyPluginCallback<{ prisma: PrismaClient; config: AppConfig }> = (app, { prisma, config }, done) => {
  const read = requirePermission('analysis:read');
  const run = requirePermission('analysis:run');
  const admin = requirePermission('analysis:admin');

  app.post(
    '/v1/analysis/runs',
    { preHandler: run, config: { rateLimit: { max: config.rateLimit.analysisRunsPerMin, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const header = request.headers['idempotency-key'];
      if (typeof header !== 'string' || !IDEMPOTENCY_KEY.test(header)) {
        throw new AppError('validation_failed', 'Starting a run requires an Idempotency-Key header of 8-128 letters, digits, ".", "_", ":" or "-".');
      }
      const body = CreateAnalysisRunBody.parse(request.body ?? {});
      const raw = request.body as Record<string, unknown> | null;
      if (config.llm.provider !== 'mock' && !(raw && typeof raw === 'object' && 'budget' in raw)) {
        // Runs on a paid provider must state their own limits rather than inherit defaults.
        throw new AppError('validation_failed', 'A run on a paid model provider must set an explicit budget.');
      }
      if (body.budget.maxCostUsd !== undefined && !priceOf(config.prices, config.llm.model)) {
        // A spending limit that cannot be measured is not accepted (fail closed).
        throw new AppError('validation_failed', `No price is configured for model ${config.llm.model}, so a cost limit cannot be enforced.`);
      }
      const session = sessionOf(request);
      await assertPaidCallsAllowed(prisma, session.organizationId, config.llm.provider, config.llm.model, config.prices);
      const { runId, replayed } = await createAnalysisRun(prisma, {
        traceparent: traceparentFor(request),
        organizationId: session.organizationId,
        userId: session.userId,
        idempotencyKey: header,
        body,
        provider: config.llm.provider,
        model: config.llm.model,
      });
      const detail = await getAnalysisRun(prisma, session.organizationId, runId);
      reply.code(replayed ? 200 : 202);
      return { run: detail, replayed };
    },
  );

  app.get('/v1/analysis/runs', { preHandler: read }, async (request) => listAnalysisRuns(prisma, sessionOf(request).organizationId, PageQuery.parse(request.query)));

  app.get('/v1/analysis/runs/:id', { preHandler: read }, async (request) => {
    const detail = await getAnalysisRun(prisma, sessionOf(request).organizationId, idOf(request.params, 'Run'));
    if (!detail) throw new AppError('not_found', 'Run not found.');
    return detail;
  });

  app.post('/v1/analysis/runs/:id/cancel', { preHandler: run }, async (request) => {
    const organizationId = sessionOf(request).organizationId;
    const id = idOf(request.params, 'Run');
    const result = await cancelAnalysisRun(prisma, organizationId, id);
    if (result === 'not_found') throw new AppError('not_found', 'Run not found.');
    if (result === 'already_finished') throw new AppError('conflict', 'The run has already finished.');
    return getAnalysisRun(prisma, organizationId, id);
  });

  app.get('/v1/analysis/taxonomies', { preHandler: read }, async (request) => listTaxonomies(prisma, sessionOf(request).organizationId, PageQuery.parse(request.query)));

  app.get('/v1/analysis/taxonomies/:id', { preHandler: read }, async (request) => {
    const taxonomy = await getTaxonomy(prisma, sessionOf(request).organizationId, idOf(request.params, 'Taxonomy'));
    if (!taxonomy) throw new AppError('not_found', 'Taxonomy not found.');
    return taxonomy;
  });

  app.get('/v1/analysis/topics/:id/conversations', { preHandler: read }, async (request) => {
    const page = await listTopicConversations(prisma, sessionOf(request).organizationId, idOf(request.params, 'Topic'), PageQuery.parse(request.query));
    if (!page) throw new AppError('not_found', 'Topic not found.');
    return page;
  });

  app.get('/v1/analysis/conversations/:id/extraction', { preHandler: read }, async (request) => {
    const extraction = await getConversationExtraction(prisma, sessionOf(request).organizationId, idOf(request.params, 'Extraction'));
    if (!extraction) throw new AppError('not_found', 'This conversation has not been analysed yet.');
    return extraction;
  });

  app.post('/v1/analysis/tasks/:id/replay', { preHandler: admin }, async (request) => {
    const result = await replayTask(prisma, sessionOf(request).organizationId, idOf(request.params, 'Task'));
    if (result === 'not_found') throw new AppError('not_found', 'Task not found.');
    if (result === 'not_dead_lettered') throw new AppError('conflict', 'Only dead-lettered tasks can be replayed.');
    if (result === 'run_finished') throw new AppError('conflict', 'The run has finished; start a new run instead.');
    return { replayed: true };
  });
  done();
};
