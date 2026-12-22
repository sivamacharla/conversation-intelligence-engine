import { setSpendingLimits, spendingSummary, type PrismaClient } from '@cie/db';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';

const Limits = z
  .object({ dailyCostUsd: z.number().min(0).max(10_000), monthlyCostUsd: z.number().min(0).max(100_000) })
  .strict()
  .refine((l) => l.monthlyCostUsd >= l.dailyCostUsd, { message: 'the monthly limit must be at least the daily limit', path: ['monthlyCostUsd'] });

/** Spending against limits. Setting limits is what allows paid model calls, so it is for administrators and audited. */
export const usageRoutes: FastifyPluginCallback<{ prisma: PrismaClient }> = (app, { prisma }, done) => {
  const admin = requirePermission('analysis:admin');
  app.get('/v1/usage', { preHandler: admin }, (request) => spendingSummary(prisma, sessionOf(request).organizationId));
  app.post('/v1/usage/limits', { preHandler: admin }, async (request) => {
    const s = sessionOf(request);
    await setSpendingLimits(prisma, s.organizationId, s.userId, Limits.parse(request.body ?? {}));
    return spendingSummary(prisma, s.organizationId);
  });
  done();
};
