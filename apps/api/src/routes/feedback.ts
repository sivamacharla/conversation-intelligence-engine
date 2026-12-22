import { promptRegistry } from '@cie/agents';
import { FeedbackBody } from '@cie/contracts';
import { exportFeedbackDataset, feedbackSummary, submitFeedback, type PrismaClient } from '@cie/db';
import type { FastifyPluginCallback } from 'fastify';
import { requirePermission, sessionOf } from '../auth';

export const feedbackRoutes: FastifyPluginCallback<{ prisma: PrismaClient }> = (app, { prisma }, done) => {
  const read = requirePermission('analysis:read');
  const admin = requirePermission('analysis:admin');

  app.post('/v1/feedback', { preHandler: read }, async (request, reply) => {
    const s = sessionOf(request);
    const feedback = await submitFeedback(prisma, s.organizationId, s.userId, FeedbackBody.parse(request.body ?? {}));
    reply.code(201);
    return feedback;
  });

  app.get('/v1/feedback/summary', { preHandler: read }, async (request) => feedbackSummary(prisma, sessionOf(request).organizationId));

  app.get('/v1/feedback/export', { preHandler: admin }, async (request, reply) => {
    reply.header('content-type', 'application/x-ndjson; charset=utf-8');
    return exportFeedbackDataset(prisma, sessionOf(request).organizationId);
  });

  /** Versions and hashes of every prompt the system can send (no prompt text). */
  app.get('/v1/prompts', { preHandler: read }, () => ({ items: promptRegistry() }));
  done();
};
