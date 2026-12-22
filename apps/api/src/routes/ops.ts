import { opsMetrics, type PrismaClient } from '@cie/db';
import type { RequestMetrics } from '@cie/observability';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';

const Query = z.object({ window: z.enum(['1h', '24h', '7d']).default('24h') }).strict();

/**
 * Operational metrics for administrators: this API process's request counts and latency
 * percentiles (since it started), and the organization's measured LLM, task and queue figures.
 */
export const opsRoutes: FastifyPluginCallback<{ prisma: PrismaClient; metrics: RequestMetrics }> = (app, { prisma, metrics }, done) => {
  app.get('/v1/ops/metrics', { preHandler: requirePermission('analysis:admin') }, async (request) => {
    const { window } = Query.parse(request.query);
    const memory = process.memoryUsage();
    return {
      api: { uptimeSec: Math.round(process.uptime()), rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, requests: metrics.snapshot() },
      ...(await opsMetrics(prisma, sessionOf(request).organizationId, window)),
    };
  });
  done();
};
