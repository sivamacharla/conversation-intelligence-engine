import { AppError } from '@cie/contracts';
import type { PrismaClient } from '@cie/db';
import { toSafeErrorLog } from '@cie/observability';
import type { FastifyPluginCallback } from 'fastify';

export const healthRoutes: FastifyPluginCallback<{ prisma: PrismaClient }> = (app, { prisma }, done) => {
  app.get('/health/live', { config: { rateLimit: false } }, () => ({ status: 'ok' }));

  app.get('/health/ready', { config: { rateLimit: false } }, async (request) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch (error) {
      request.log.warn({ err: toSafeErrorLog(error) }, 'database not reachable');
      throw new AppError('service_unavailable', 'The database is not reachable.');
    }
    return { status: 'ready', checks: { database: 'ok' } };
  });
  done();
};
