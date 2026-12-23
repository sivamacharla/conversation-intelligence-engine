import { Readable } from 'node:stream';
import { AppError, Uuid } from '@cie/contracts';
import { deleteConversation, deleteOrganization, discardUpload, exportOrganization, setRetention, type PrismaClient } from '@cie/db';
import type { ObjectStore } from '@cie/storage';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, SESSION_COOKIE, sessionOf } from '../auth';
import type { AppConfig } from '../config';
import { cookieOptions } from './auth';

/** Retention, export and deletion of an organization's data. Administrators only; every action is audited. */
export const privacyRoutes: FastifyPluginCallback<{ prisma: PrismaClient; config: AppConfig; store: ObjectStore }> = (app, { prisma, config, store }, done) => {
  const manage = requirePermission('data:manage');
  const strict = { rateLimit: { max: 5, timeWindow: '1 minute' } };

  app.get('/v1/organization/retention', { preHandler: manage }, async (request) => ({ days: (await prisma.organization.findUniqueOrThrow({ where: { id: sessionOf(request).organizationId }, select: { retentionDays: true } })).retentionDays }));
  app.post('/v1/organization/retention', { preHandler: manage }, async (request) => {
    const s = sessionOf(request);
    const { days } = z.object({ days: z.number().int().min(1).max(3_650).nullable() }).strict().parse(request.body);
    await setRetention(prisma, s.organizationId, s.userId, days);
    return { days };
  });

  app.get('/v1/organization/export', { preHandler: manage, config: strict }, async (request, reply) => {
    const s = sessionOf(request);
    await prisma.auditEvent.create({ data: { organizationId: s.organizationId, actorType: 'user', actorId: s.userId, action: 'data_exported', entityType: 'organization', entityId: s.organizationId, details: {} } });
    return reply
      .header('content-type', 'application/x-ndjson; charset=utf-8')
      .header('content-disposition', `attachment; filename="${s.organizationSlug}-export.ndjson"`)
      .header('cache-control', 'no-store')
      .send(Readable.from(exportOrganization(prisma, s.organizationId)));
  });

  app.post('/v1/conversations/:id/delete', { preHandler: manage }, async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    if (!Uuid.safeParse(id).success) throw new AppError('not_found', 'Conversation not found.');
    const s = sessionOf(request);
    await deleteConversation(prisma, s.organizationId, s.userId, id);
    return reply.code(204).send();
  });

  app.post('/v1/organization/delete', { preHandler: manage, config: strict }, async (request, reply) => {
    const s = sessionOf(request);
    const { confirm } = z.object({ confirm: z.string().max(64) }).strict().parse(request.body);
    // Demo accounts are shared by everyone who opens the demo.
    if (config.demoLoginEnabled) throw new AppError('forbidden', 'Demo organizations cannot be deleted here.');
    const { storagePaths } = await deleteOrganization(prisma, s.organizationId, confirm);
    const kept = (await Promise.all(storagePaths.map((p) => discardUpload(store, s.organizationId, p)))).filter((removed) => !removed).length;
    // The workers' sweep removes them later (see sweepStoredFiles).
    if (kept) request.log.warn({ files: kept }, 'stored files of a deleted organization could not be removed yet');
    // The audit trail went with the organization, so the fact of the deletion is kept in the server log.
    request.log.warn({ org: s.organizationSlug }, 'organization deleted by its administrator');
    reply.clearCookie(SESSION_COOKIE, cookieOptions(config));
    return reply.code(204).send();
  });
  done();
};
