import { AppError, Role, Uuid } from '@cie/contracts';
import { acceptInvitation, changePassword, createSession, decodeCursor, encodeCursor, inviteMember, listMembers, resolveSession, setMemberRole, TimeIdCursor, verifyLogin, type PrismaClient } from '@cie/db';
import type { FastifyPluginCallback, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth, requirePermission, SESSION_COOKIE, sessionOf } from '../auth';
import type { AppConfig } from '../config';
import { cookieOptions, toMe } from './auth';

const Password = z.string().min(1).max(1_000);
const Login = z.object({ email: z.email().max(254), password: Password, organizationSlug: z.string().min(1).max(64).optional(), issueBearerToken: z.boolean().optional() }).strict();
const Accept = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), password: Password }).strict();
const Change = z.object({ currentPassword: Password, newPassword: Password }).strict();
const Invite = z.object({ email: z.email().max(254), displayName: z.string().trim().min(1).max(200), role: Role }).strict();
const AuditQuery = z.object({ cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), action: z.string().max(64).optional() }).strict();
const idOf = (params: unknown) => {
  const { id } = z.object({ id: z.string() }).parse(params);
  if (!Uuid.safeParse(id).success) throw new AppError('not_found', 'Member not found.');
  return id;
};

/** Password accounts. Registered only when demo login is off, so the two modes never mix. */
export const accountRoutes: FastifyPluginCallback<{ prisma: PrismaClient; config: AppConfig }> = (app, { prisma, config }, done) => {
  const limited = { config: { rateLimit: { max: config.rateLimit.loginsPerMin, timeWindow: '1 minute' } } };
  const signIn = async (reply: FastifyReply, who: { userId: string; organizationId: string }, bearer: boolean | undefined) => {
    const { token, expiresAt } = await createSession(prisma, { ...who, ttlMs: config.sessionTtlMs });
    const session = await resolveSession(prisma, token, config.sessionPolicy);
    if (!session) throw new AppError('internal_error', 'The session could not be created.');
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions(config), expires: expiresAt });
    return { me: toMe(session, false), ...(bearer ? { token } : {}) };
  };

  app.post('/v1/auth/login', limited, async (request, reply) => {
    const body = Login.parse(request.body);
    const result = await verifyLogin(prisma, body);
    if (result.ok === 'choose') return reply.code(200).send({ organizations: result.organizations });
    if (!result.ok) {
      request.log.warn('login failed');
      throw new AppError('unauthenticated', 'The email or password is not correct, or the account is temporarily locked.');
    }
    return signIn(reply, result, body.issueBearerToken);
  });

  app.post('/v1/auth/accept-invitation', limited, async (request, reply) => {
    const body = Accept.parse(request.body);
    return signIn(reply, await acceptInvitation(prisma, body.token, body.password), false);
  });

  app.post('/v1/auth/password', { preHandler: requireAuth, ...limited }, async (request, reply) => {
    const s = sessionOf(request);
    const body = Change.parse(request.body);
    await changePassword(prisma, s.userId, s.sessionId, body.currentPassword, body.newPassword);
    return reply.code(204).send();
  });
  done();
};

/** Who belongs to the organization, and its audit trail. Administrators only. */
export const memberRoutes: FastifyPluginCallback<{ prisma: PrismaClient }> = (app, { prisma }, done) => {
  const manage = requirePermission('members:manage');
  app.get('/v1/members', { preHandler: manage }, (request) => listMembers(prisma, sessionOf(request).organizationId));
  app.post('/v1/members/invitations', { preHandler: manage }, async (request, reply) => {
    const s = sessionOf(request);
    const i = await inviteMember(prisma, s.organizationId, s.userId, Invite.parse(request.body));
    // The token is shown once, to the administrator who passes it on. It is not logged or stored.
    return reply.code(201).header('cache-control', 'no-store').send({ id: i.id, token: i.token, expiresAt: i.expiresAt.toISOString() });
  });
  app.post('/v1/members/:id/role', { preHandler: manage }, async (request) => {
    const s = sessionOf(request);
    await setMemberRole(prisma, s.organizationId, s.userId, idOf(request.params), z.object({ role: Role }).strict().parse(request.body).role);
    return listMembers(prisma, s.organizationId);
  });
  app.post('/v1/members/:id/remove', { preHandler: manage }, async (request) => {
    const s = sessionOf(request);
    await setMemberRole(prisma, s.organizationId, s.userId, idOf(request.params), null);
    return listMembers(prisma, s.organizationId);
  });

  app.get('/v1/audit', { preHandler: requirePermission('audit:read') }, async (request) => {
    const q = AuditQuery.parse(request.query);
    const cursor = q.cursor ? decodeCursor(q.cursor, TimeIdCursor) : null;
    if (q.cursor && !cursor) throw new AppError('validation_failed', 'The cursor is not valid.');
    const at = cursor ? new Date(cursor.t) : undefined;
    const rows = await prisma.auditEvent.findMany({
      where: { organizationId: sessionOf(request).organizationId, ...(q.action ? { action: q.action } : {}), ...(cursor && at ? { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: cursor.id } }] } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      omit: { organizationId: true },
    });
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    return { items, nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.createdAt.toISOString(), id: last.id }) : null };
  });
  done();
};
