import { AppError } from '@cie/contracts';
import type { PrismaClient } from '@cie/db';
import { toSafeErrorLog } from '@cie/observability';
import { StorageUnavailableError, type ObjectStore } from '@cie/storage';
import type { FastifyPluginCallback } from 'fastify';

export const healthRoutes: FastifyPluginCallback<{ prisma: PrismaClient; store: ObjectStore }> = (app, { prisma, store }, done) => {
  // Asked every few seconds by load balancers, so the storage is not: an answer is kept for 30 s.
  let storage = { at: 0, state: 'ok' as 'ok' | 'unavailable' };
  const storageState = async (warn: (code: string) => void) => {
    if (Date.now() - storage.at < 30_000) return storage.state;
    const state = await store.check().then(() => 'ok' as const, (error: unknown) => {
      warn(error instanceof StorageUnavailableError ? error.reason : 'unknown');
      return 'unavailable' as const;
    });
    storage = { at: Date.now(), state };
    return state;
  };
  app.get('/health/live', { config: { rateLimit: false } }, () => ({ status: 'ok' }));

  app.get('/health/ready', { config: { rateLimit: false } }, async (request) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch (error) {
      request.log.warn({ err: toSafeErrorLog(error) }, 'database not reachable');
      throw new AppError('service_unavailable', 'The database is not reachable.');
    }
    // Reported, but not a reason to take the API out of service: everything except new uploads works.
    return { status: 'ready', checks: { database: 'ok', storage: await storageState((code) => request.log.warn({ code }, 'upload storage not reachable')) } };
  });
  done();
};
