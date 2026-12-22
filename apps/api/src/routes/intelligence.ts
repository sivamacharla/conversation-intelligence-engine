import { IntelligenceQuery } from '@cie/contracts';
import { intelligenceOverview, type PrismaClient } from '@cie/db';
import type { FastifyPluginCallback } from 'fastify';
import { requirePermission, sessionOf } from '../auth';

export const intelligenceRoutes: FastifyPluginCallback<{ prisma: PrismaClient }> = (app, { prisma }, done) => {
  const read = requirePermission('analysis:read');

  /** Exact, reproducible analytics for a window; see docs/API.md for denominators and methods. */
  app.get('/v1/intelligence/overview', { preHandler: read }, async (request) => {
    const query = IntelligenceQuery.parse(request.query);
    return intelligenceOverview(prisma, sessionOf(request).organizationId, query);
  });
  done();
};
