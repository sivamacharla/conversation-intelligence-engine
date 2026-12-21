import { AppError, DemoLoginBody, PERMISSIONS, hasPermission, type MeDto, type Permission } from '@cie/contracts';
import {
  createSession,
  findDemoMembership,
  listDemoUsers,
  resolveSession,
  revokeSession,
  type PrismaClient,
  type SessionContext,
} from '@cie/db';
import type { FastifyPluginCallback } from 'fastify';
import { requireAuth, SESSION_COOKIE, sessionOf } from '../auth';
import type { AppConfig } from '../config';

export function toMe(session: SessionContext, demoMode: boolean): MeDto {
  return {
    user: { id: session.userId, email: session.email, displayName: session.displayName },
    organization: { id: session.organizationId, slug: session.organizationSlug, name: session.organizationName },
    role: session.role,
    permissions: (Object.keys(PERMISSIONS) as Permission[]).filter((p) => hasPermission(session.role, p)),
    demoMode,
    sessionExpiresAt: session.expiresAt.toISOString(),
  };
}

export const authRoutes: FastifyPluginCallback<{ prisma: PrismaClient; config: AppConfig }> = (app, { prisma, config }, done) => {
  const cookieOptions = {
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: config.nodeEnv === 'production',
    path: '/',
  };

  app.get('/v1/auth/demo-users', async () => {
    if (!config.demoLoginEnabled) throw new AppError('not_found', 'Demo login is disabled.');
    return { items: await listDemoUsers(prisma) };
  });

  app.post('/v1/auth/demo-login', { config: { rateLimit: { max: config.rateLimit.loginsPerMin, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!config.demoLoginEnabled) throw new AppError('not_found', 'Demo login is disabled.');
    const body = DemoLoginBody.parse(request.body);
    const membership = await findDemoMembership(prisma, body.email);
    if (!membership) throw new AppError('unauthenticated', 'That is not a demo account.');
    const { token, expiresAt } = await createSession(prisma, { ...membership, ttlMs: config.sessionTtlMs });
    const session = await resolveSession(prisma, token);
    if (!session) throw new AppError('internal_error', 'The session could not be created.');
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, expires: expiresAt });
    request.log.info({ org: session.organizationSlug, role: session.role }, 'demo login');
    return { me: toMe(session, true), ...(body.issueBearerToken ? { token } : {}) };
  });

  app.post('/v1/auth/logout', { preHandler: requireAuth }, async (request, reply) => {
    await revokeSession(prisma, sessionOf(request).sessionId);
    reply.clearCookie(SESSION_COOKIE, cookieOptions);
    return reply.code(204).send();
  });

  app.get('/v1/me', { preHandler: requireAuth }, (request) => toMe(sessionOf(request), config.demoLoginEnabled));
  done();
};
