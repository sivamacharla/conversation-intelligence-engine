import { createHash, randomBytes } from 'node:crypto';
import type { DemoUserDto, Role } from '@cie/contracts';
import type { PrismaClient } from '@prisma/client';

export interface SessionContext {
  sessionId: string;
  userId: string;
  email: string;
  displayName: string;
  organizationId: string;
  organizationSlug: string;
  organizationName: string;
  role: Role;
  expiresAt: Date;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export async function createSession(
  prisma: PrismaClient,
  input: { userId: string; organizationId: string; ttlMs: number },
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + input.ttlMs);
  await prisma.session.create({
    data: { tokenHash: hashToken(token), userId: input.userId, organizationId: input.organizationId, expiresAt },
  });
  return { token, expiresAt };
}

/**
 * Resolves a bearer or cookie token to a session. The role is read from the current membership on
 * every call, so removing a membership revokes access immediately.
 */
export async function resolveSession(prisma: PrismaClient, token: string): Promise<SessionContext | null> {
  if (!TOKEN_SHAPE.test(token)) return null;
  const session = await prisma.session.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { user: true, organization: true },
  });
  if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now()) return null;
  const membership = await prisma.membership.findUnique({
    where: { organizationId_userId: { organizationId: session.organizationId, userId: session.userId } },
  });
  if (!membership) return null;
  return {
    sessionId: session.id,
    userId: session.userId,
    email: session.user.email,
    displayName: session.user.displayName,
    organizationId: session.organizationId,
    organizationSlug: session.organization.slug,
    organizationName: session.organization.name,
    role: membership.role,
    expiresAt: session.expiresAt,
  };
}

export async function revokeSession(prisma: PrismaClient, sessionId: string): Promise<void> {
  await prisma.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function listDemoUsers(prisma: PrismaClient): Promise<DemoUserDto[]> {
  const memberships = await prisma.membership.findMany({
    where: { user: { isDemo: true } },
    include: { user: true, organization: true },
    orderBy: [{ organization: { slug: 'asc' } }, { role: 'asc' }],
  });
  return memberships.map((m) => ({
    email: m.user.email,
    displayName: m.user.displayName,
    organizationName: m.organization.name,
    organizationSlug: m.organization.slug,
    role: m.role,
  }));
}

/** Demo users belong to exactly one organization; returns null for anyone else. */
export async function findDemoMembership(prisma: PrismaClient, email: string) {
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() }, include: { memberships: true } });
  if (!user?.isDemo || user.memberships.length !== 1) return null;
  const [membership] = user.memberships;
  return membership ? { userId: user.id, organizationId: membership.organizationId } : null;
}
