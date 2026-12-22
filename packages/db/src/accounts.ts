import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { AppError, type Role } from '@cie/contracts';
import type { Prisma, PrismaClient } from '@prisma/client';
import { hashToken } from './auth';

/** OWASP's scrypt setting with 32 MiB of memory per hash. Stored with each hash, so it can be raised later. */
const PARAMS = { N: 2 ** 15, r: 8, p: 3 };
const KEY_BYTES = 32;
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;
export const INVITATION_TTL_MS = 7 * 86_400_000;
/** Failures allowed before each further one locks the account for longer, up to 15 minutes. */
const FREE_FAILURES = 5;
const MAX_LOCK_MS = 15 * 60_000;

/** Hashing uses real memory and CPU: only a few run at once, so a burst of logins cannot exhaust the process. */
let running = 0;
const waiting: Array<() => void> = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= 4) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}
const derive = (password: string, salt: Buffer, o: ScryptOptions) =>
  limited(() => new Promise<Buffer>((resolve, reject) => scrypt(password.normalize('NFKC'), salt, KEY_BYTES, { ...o, maxmem: 128 * 1024 * 1024 }, (e, key) => (e ? reject(e) : resolve(key)))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, PARAMS);
  return ['scrypt', PARAMS.N, PARAMS.r, PARAMS.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const key = await derive(password, Buffer.from(salt, 'base64url'), { N: Number(n), r: Number(r), p: Number(p) });
  return expected.length === key.length && timingSafeEqual(expected, key);
}

const COMMON = /^(?:password|passw0rd|letmein|welcome|qwerty|admin|changeme|iloveyou|123456)/i;

/** Length matters most; the rest refuses only what an attacker tries first. */
export function passwordProblem(password: string, email: string): string | null {
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  const lower = password.toLowerCase();
  const local = email.toLowerCase().split('@')[0]!;
  if (local.length >= 4 && lower.includes(local)) return 'Do not use your email address in the password.';
  if (COMMON.test(password) || new Set(lower).size < 5) return 'This password is too easy to guess.';
  return null;
}

/** Compared against when there is no account, so a missing account takes as long as a wrong password. */
let decoy: Promise<string> | null = null;

export type LoginResult = { ok: true; userId: string; organizationId: string } | { ok: false } | { ok: 'choose'; organizations: Array<{ slug: string; name: string }> };

/**
 * Checks an email and password. Every failure looks the same to the caller (unknown account, demo
 * user, wrong password, locked), so it reveals nothing about which accounts exist. Failures are
 * counted in the database, so the lock holds across API processes and client addresses.
 */
export async function verifyLogin(prisma: PrismaClient, input: { email: string; password: string; organizationSlug?: string }): Promise<LoginResult> {
  const user = await prisma.user.findUnique({ where: { email: input.email.toLowerCase() }, include: { memberships: { include: { organization: { select: { id: true, slug: true, name: true } } } } } });
  const locked = Boolean(user?.lockedUntil && user.lockedUntil > new Date());
  const usable = user && !user.isDemo && user.passwordHash ? user.passwordHash : null;
  const matches = await verifyPassword(input.password.slice(0, PASSWORD_MAX), usable ?? (await (decoy ??= hashPassword(randomBytes(16).toString('hex')))));
  if (!user || !usable || locked) return { ok: false };
  if (!matches) {
    await prisma.$executeRaw`
      UPDATE users SET failed_logins = failed_logins + 1,
        locked_until = CASE WHEN failed_logins + 1 >= ${FREE_FAILURES} THEN now() + LEAST(${MAX_LOCK_MS}, 30000 * power(2, LEAST(failed_logins + 1 - ${FREE_FAILURES}, 10))) * interval '1 millisecond' ELSE locked_until END
      WHERE id = ${user.id}::uuid`;
    return { ok: false };
  }
  if (user.failedLogins || user.lockedUntil) await prisma.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null } });
  const organizations = user.memberships.map((m) => m.organization);
  const chosen = input.organizationSlug ? organizations.find((o) => o.slug === input.organizationSlug) : organizations.length === 1 ? organizations[0] : undefined;
  if (chosen) return { ok: true, userId: user.id, organizationId: chosen.id };
  if (!organizations.length || input.organizationSlug) return { ok: false };
  return { ok: 'choose', organizations: organizations.map(({ slug, name }) => ({ slug, name })) };
}

/** Changes a password and ends every other session of the account. */
export async function changePassword(prisma: PrismaClient, userId: string, keepSessionId: string, current: string, next: string): Promise<void> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (user.isDemo || !user.passwordHash || !(await verifyPassword(current.slice(0, PASSWORD_MAX), user.passwordHash))) throw new AppError('forbidden', 'The current password is not correct.');
  const problem = passwordProblem(next, user.email);
  if (problem) throw new AppError('validation_failed', problem);
  const passwordHash = await hashPassword(next);
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { passwordHash, passwordChangedAt: new Date(), failedLogins: 0, lockedUntil: null } }),
    prisma.session.updateMany({ where: { userId, id: { not: keepSessionId }, revokedAt: null }, data: { revokedAt: new Date() } }),
  ]);
}

// --- members ----------------------------------------------------------------------------------

const audit = (tx: Prisma.TransactionClient | PrismaClient, organizationId: string, actorId: string | null, action: string, entityId: string, details: Prisma.InputJsonValue = {}) =>
  tx.auditEvent.create({ data: { organizationId, actorType: actorId ? 'user' : 'system', actorId, action, entityType: 'member', entityId, details } });

/**
 * Creates a one-time invitation and returns its token, which is shown once and never stored. There
 * is no email integration: the administrator passes the link on.
 */
export async function inviteMember(prisma: PrismaClient, organizationId: string, invitedByUserId: string | null, input: { email: string; displayName: string; role: Role }): Promise<{ id: string; token: string; expiresAt: Date }> {
  const email = input.email.toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email }, include: { memberships: { where: { organizationId } } } });
  if (existing?.isDemo) throw new AppError('validation_failed', 'Demo users cannot be invited.');
  if (existing?.memberships.length) throw new AppError('conflict', 'This person is already a member.');
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  return prisma.$transaction(async (tx) => {
    // A new invitation replaces earlier open ones for the same address.
    await tx.invitation.deleteMany({ where: { organizationId, email, acceptedAt: null } });
    const i = await tx.invitation.create({ data: { organizationId, email, displayName: input.displayName, role: input.role, tokenHash: hashToken(token), invitedByUserId, expiresAt } });
    await audit(tx, organizationId, invitedByUserId, 'member_invited', i.id, { role: input.role });
    return { id: i.id, token, expiresAt };
  });
}

/**
 * Accepts an invitation once. A new person chooses a password; someone who already has an account
 * must prove it with the existing one, so an invitation cannot take an account over.
 */
export async function acceptInvitation(prisma: PrismaClient, token: string, password: string): Promise<{ userId: string; organizationId: string }> {
  const invalid = () => new AppError('forbidden', 'This invitation is not valid or has expired.');
  const invitation = await prisma.invitation.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!invitation || invitation.acceptedAt || invitation.expiresAt <= new Date()) throw invalid();
  const existing = await prisma.user.findUnique({ where: { email: invitation.email } });
  if (existing?.isDemo) throw invalid();
  let passwordHash: string | null = null;
  if (existing?.passwordHash) {
    if (!(await verifyPassword(password.slice(0, PASSWORD_MAX), existing.passwordHash))) throw new AppError('forbidden', 'Enter the password of your existing account.');
  } else {
    const problem = passwordProblem(password, invitation.email);
    if (problem) throw new AppError('validation_failed', problem);
    passwordHash = await hashPassword(password);
  }
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.invitation.updateMany({ where: { id: invitation.id, acceptedAt: null, expiresAt: { gt: new Date() } }, data: { acceptedAt: new Date() } });
    if (claimed.count !== 1) throw invalid();
    const user = existing
      ? passwordHash
        ? await tx.user.update({ where: { id: existing.id }, data: { passwordHash, passwordChangedAt: new Date() } })
        : existing
      : await tx.user.create({ data: { email: invitation.email, displayName: invitation.displayName, passwordHash, passwordChangedAt: new Date() } });
    await tx.membership.create({ data: { organizationId: invitation.organizationId, userId: user.id, role: invitation.role } });
    await audit(tx, invitation.organizationId, user.id, 'member_joined', user.id, { role: invitation.role });
    return { userId: user.id, organizationId: invitation.organizationId };
  });
}

export async function listMembers(prisma: PrismaClient, organizationId: string) {
  const [members, invitations] = await Promise.all([
    prisma.membership.findMany({ where: { organizationId }, include: { user: { select: { id: true, email: true, displayName: true } } }, orderBy: { createdAt: 'asc' } }),
    prisma.invitation.findMany({ where: { organizationId, acceptedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'asc' } }),
  ]);
  return {
    members: members.map((m) => ({ userId: m.user.id, email: m.user.email, displayName: m.user.displayName, role: m.role })),
    invitations: invitations.map((i) => ({ id: i.id, email: i.email, displayName: i.displayName, role: i.role, expiresAt: i.expiresAt.toISOString() })),
  };
}

/** Changes or removes (role null) a membership. An organization always keeps an administrator. */
export async function setMemberRole(prisma: PrismaClient, organizationId: string, actorId: string, userId: string, role: Role | null): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // Locking all memberships of the organization serialises two administrators demoting each other.
    const rows = await tx.$queryRaw<Array<{ user_id: string; role: Role }>>`SELECT user_id, role::text AS role FROM memberships WHERE organization_id = ${organizationId}::uuid ORDER BY id FOR UPDATE`;
    const target = rows.find((r) => r.user_id === userId);
    if (!target) throw new AppError('not_found', 'Member not found.');
    if (target.role === 'admin' && role !== 'admin' && rows.filter((r) => r.role === 'admin').length === 1) throw new AppError('conflict', 'An organization needs at least one administrator.');
    const where = { organizationId_userId: { organizationId, userId } };
    if (role) await tx.membership.update({ where, data: { role } });
    else {
      await tx.membership.delete({ where });
      await tx.session.updateMany({ where: { organizationId, userId, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    await audit(tx, organizationId, actorId, role ? 'member_role_changed' : 'member_removed', userId, { from: target.role, to: role });
  });
}

/** The first administrator of a new organization: creates it with an open invitation. Used by the CLI. */
export async function bootstrapOrganization(prisma: PrismaClient, input: { slug: string; name: string; email: string; displayName: string }) {
  if (await prisma.organization.findUnique({ where: { slug: input.slug } })) throw new AppError('conflict', `Organization "${input.slug}" already exists.`);
  const org = await prisma.organization.create({ data: { slug: input.slug, name: input.name } });
  const invitation = await inviteMember(prisma, org.id, null, { email: input.email, displayName: input.displayName, role: 'admin' });
  return { organizationId: org.id, ...invitation };
}
