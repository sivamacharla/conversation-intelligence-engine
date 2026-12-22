/** Phase 10: password accounts, session policy, members, audit access, retention, export and deletion on real PostgreSQL. */
import { randomBytes } from 'node:crypto';
import { applyRetention, bootstrapOrganization, createSession, hashPassword, inviteMember, REMOVED_ANSWER, verifyPassword, type SeededTenant } from '@cie/db';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CEDAR, createTestApp, db, get, HARBOR, login, resetData, type TestApp } from './helpers';
import { Scenario, times } from './scenario';

let demo: TestApp;
let real: TestApp;
let harbor: SeededTenant;
let cedar: SeededTenant;
const PASSWORD = 'correct horse battery staple';
const post = (app: FastifyInstance, url: string, payload: object = {}, token?: string) => app.inject({ method: 'POST', url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
const signIn = (email: string, password: string, extra = {}) => post(real.app, '/v1/auth/login', { email, password, issueBearerToken: true, ...extra });
const tokenOf = async (email: string, password = PASSWORD) => (await signIn(email, password)).json<{ token: string }>().token;

beforeAll(async () => {
  demo = await createTestApp();
  real = await createTestApp({ DEMO_LOGIN_ENABLED: 'false' });
});
beforeEach(async () => {
  const t = await resetData();
  harbor = t.harborview!;
  cedar = t['cedar-ridge']!;
});
afterAll(async () => {
  await demo.app.close();
  await real.app.close();
});

/** A real organization with an administrator who accepted their invitation. */
async function acme(slug = 'acme', email = 'root@acme.test') {
  const { organizationId, token } = await bootstrapOrganization(db(), { slug, name: slug, email, displayName: 'Root' });
  expect((await post(real.app, '/v1/auth/accept-invitation', { token, password: PASSWORD })).statusCode).toBe(200);
  return { organizationId, email, admin: await tokenOf(email) };
}
async function member(admin: string, email: string, role: string) {
  const { token } = (await post(real.app, '/v1/members/invitations', { email, displayName: email, role }, admin)).json<{ token: string }>();
  await post(real.app, '/v1/auth/accept-invitation', { token, password: PASSWORD });
  return tokenOf(email);
}

describe('passwords', () => {
  it('are salted, memory-hard hashes that verify only the right password', async () => {
    const [a, b] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^scrypt\$32768\$8\$3\$/);
    expect(await verifyPassword(PASSWORD, a)).toBe(true);
    expect(await verifyPassword(`${PASSWORD} `, a)).toBe(false);
    for (const bad of ['', 'x', 'scrypt$1$1$1$$', 'bcrypt$32768$8$3$a$b']) expect(await verifyPassword(PASSWORD, bad)).toBe(false);
  });
  it('weak passwords are refused when an account is created', async () => {
    const { token } = await bootstrapOrganization(db(), { slug: 'weak', name: 'Weak', email: 'jordan@weak.test', displayName: 'J' });
    for (const password of ['short', 'password123456', 'aaaaaaaaaaaaaa', 'jordan-is-great']) expect((await post(real.app, '/v1/auth/accept-invitation', { token, password })).statusCode).toBe(422);
    expect((await post(real.app, '/v1/auth/accept-invitation', { token, password: PASSWORD })).statusCode).toBe(200);
  });
});

describe('signing in', () => {
  it('unknown account, wrong password and demo user get the same answer', async () => {
    const { email } = await acme();
    const answers = await Promise.all([signIn('nobody@acme.test', PASSWORD), signIn(email, 'wrong password here'), signIn(HARBOR.admin, PASSWORD)]);
    expect(answers.map((r) => r.statusCode)).toEqual([401, 401, 401]);
    expect(new Set(answers.map((r) => r.json<{ error: { message: string } }>().error.message)).size).toBe(1);
  });
  it('locks after repeated failures, even with the right password, and says nothing about it', async () => {
    const { email } = await acme();
    for (let i = 0; i < 5; i++) await signIn(email, 'wrong password here');
    const locked = await signIn(email, PASSWORD);
    expect(locked.statusCode).toBe(401);
    expect((await db().user.findUniqueOrThrow({ where: { email } })).lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    await db().user.update({ where: { email }, data: { lockedUntil: new Date(Date.now() - 1) } });
    expect((await signIn(email, PASSWORD)).statusCode).toBe(200);
    expect(await db().user.findUniqueOrThrow({ where: { email } })).toMatchObject({ failedLogins: 0, lockedUntil: null });
  });
  it('the cookie is httpOnly and strict, and no response or log contains a password', async () => {
    const { email } = await acme();
    const res = await post(real.app, '/v1/auth/login', { email, password: PASSWORD });
    expect(String(res.headers['set-cookie'])).toMatch(/HttpOnly.*SameSite=Strict/);
    expect(res.json()).not.toHaveProperty('token');
    expect(res.body + real.logs.join('')).not.toContain(PASSWORD);
  });
  it('someone in two organizations chooses one, only after the password is right', async () => {
    const a = await acme();
    const { token } = await bootstrapOrganization(db(), { slug: 'second', name: 'Second', email: a.email, displayName: 'Root' });
    // Joining needs the password of the existing account, so an invitation cannot take it over.
    expect((await post(real.app, '/v1/auth/accept-invitation', { token, password: 'a brand new password' })).statusCode).toBe(403);
    expect((await post(real.app, '/v1/auth/accept-invitation', { token, password: PASSWORD })).statusCode).toBe(200);
    expect((await signIn(a.email, PASSWORD)).json<{ organizations: Array<{ slug: string }> }>().organizations.map((o) => o.slug).sort()).toEqual(['acme', 'second']);
    expect((await signIn(a.email, 'wrong password here')).body).not.toContain('second');
    expect((await signIn(a.email, PASSWORD, { organizationSlug: 'second' })).json()).toMatchObject({ me: { organization: { slug: 'second' } } });
    expect((await signIn(a.email, PASSWORD, { organizationSlug: 'harborview' })).statusCode).toBe(401);
  });
});

describe('the two modes never mix', () => {
  it('password routes do not exist in demo mode, and demo login does not exist outside it', async () => {
    expect((await post(demo.app, '/v1/auth/login', { email: 'a@b.test', password: 'x' })).statusCode).toBe(404);
    expect((await post(real.app, '/v1/auth/demo-login', { email: HARBOR.admin })).statusCode).toBe(404);
    expect((await real.app.inject({ url: '/v1/auth/demo-users' })).statusCode).toBe(404);
    expect((await real.app.inject({ url: '/v1/auth/mode' })).json()).toEqual({ mode: 'password' });
  });
  it('a demo session made earlier stops working as soon as demo mode is off', async () => {
    const token = await login(demo.app, HARBOR.admin);
    expect((await get(demo.app, token, '/v1/me')).statusCode).toBe(200);
    expect((await get(real.app, token, '/v1/me')).statusCode).toBe(401);
  });
});

describe('sessions', () => {
  it('end when idle, when expired, when revoked, and when the member is removed', async () => {
    const a = await acme();
    const session = async () => (await db().session.findFirstOrThrow({ where: { organizationId: a.organizationId }, orderBy: { createdAt: 'desc' } })).id;
    const ok = async (t: string) => (await get(real.app, t, '/v1/me')).statusCode;
    expect(await ok(a.admin)).toBe(200);
    await db().session.update({ where: { id: await session() }, data: { lastSeenAt: new Date(Date.now() - 121 * 60_000) } });
    expect(await ok(a.admin)).toBe(401);
    const second = await tokenOf(a.email);
    await db().session.update({ where: { id: await session() }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await ok(second)).toBe(401);
    const viewer = await member(await tokenOf(a.email), 'v@acme.test', 'viewer');
    const admin = await tokenOf(a.email);
    const { members } = (await get(real.app, admin, '/v1/members')).json<{ members: Array<{ userId: string; email: string }> }>();
    await post(real.app, `/v1/members/${members.find((m) => m.email === 'v@acme.test')!.userId}/remove`, {}, admin);
    expect(await ok(viewer)).toBe(401);
  });
  it('changing the password ends every other session and keeps this one', async () => {
    const a = await acme();
    const other = await tokenOf(a.email);
    expect((await post(real.app, '/v1/auth/password', { currentPassword: 'wrong password here', newPassword: 'a different long phrase' }, a.admin)).statusCode).toBe(403);
    expect((await post(real.app, '/v1/auth/password', { currentPassword: PASSWORD, newPassword: 'a different long phrase' }, a.admin)).statusCode).toBe(204);
    expect((await get(real.app, a.admin, '/v1/me')).statusCode).toBe(200);
    expect((await get(real.app, other, '/v1/me')).statusCode).toBe(401);
    expect((await signIn(a.email, PASSWORD)).statusCode).toBe(401);
  });
});

describe('members and audit', () => {
  it('only administrators manage members, read the audit trail or touch data policy', async () => {
    const a = await acme();
    for (const role of ['viewer', 'analyst', 'approver']) {
      const token = await member(a.admin, `${role}@acme.test`, role);
      for (const url of ['/v1/members', '/v1/audit', '/v1/organization/retention', '/v1/organization/export']) expect((await get(real.app, token, url)).statusCode, `${role} ${url}`).toBe(403);
      for (const url of ['/v1/members/invitations', '/v1/organization/retention', '/v1/organization/delete']) expect((await post(real.app, url, {}, token)).statusCode, `${role} ${url}`).toBe(403);
    }
  });
  it('an invitation works once, expires, and never shows its token again', async () => {
    const a = await acme();
    const { token } = await inviteMember(db(), a.organizationId, null, { email: 'x@acme.test', displayName: 'X', role: 'viewer' });
    const accepted = await Promise.all(Array.from({ length: 4 }, () => post(real.app, '/v1/auth/accept-invitation', { token, password: PASSWORD })));
    expect(accepted.filter((r) => r.statusCode === 200)).toHaveLength(1);
    const late = await inviteMember(db(), a.organizationId, null, { email: 'y@acme.test', displayName: 'Y', role: 'viewer' });
    await db().invitation.update({ where: { id: late.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect((await post(real.app, '/v1/auth/accept-invitation', { token: late.token, password: PASSWORD })).statusCode).toBe(403);
    expect(JSON.stringify(await db().invitation.findMany()) + (await get(real.app, a.admin, '/v1/members')).body + real.logs.join('')).not.toContain(token);
  });
  it('an organization always keeps an administrator, even when two demote each other at once', async () => {
    const a = await acme();
    const second = await member(a.admin, 'b@acme.test', 'admin');
    const ids = (await get(real.app, a.admin, '/v1/members')).json<{ members: Array<{ userId: string; email: string }> }>().members;
    const id = (email: string) => ids.find((m) => m.email === email)!.userId;
    await Promise.all([post(real.app, `/v1/members/${id('b@acme.test')}/role`, { role: 'viewer' }, a.admin), post(real.app, `/v1/members/${id(a.email)}/role`, { role: 'viewer' }, second)]);
    expect(await db().membership.count({ where: { organizationId: a.organizationId, role: 'admin' } })).toBe(1);
  });
  it("the audit trail is paged, complete, and never another organization's", async () => {
    const a = await acme();
    await acme('other', 'root@other.test');
    for (let i = 0; i < 25; i++) await db().auditEvent.create({ data: { organizationId: a.organizationId, actorType: 'system', actorId: 't', action: 'test', entityType: 'x', entityId: a.organizationId } });
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: { items: Array<{ id: string }>; nextCursor: string | null } = (await get(real.app, a.admin, `/v1/audit?limit=10${cursor ? `&cursor=${cursor}` : ''}`)).json();
      page.items.forEach((e) => seen.add(e.id));
      cursor = page.nextCursor;
    } while (cursor);
    const mine = await db().auditEvent.findMany({ where: { organizationId: a.organizationId } });
    expect(seen).toEqual(new Set(mine.map((e) => e.id)));
    expect((await get(real.app, a.admin, '/v1/members/not-a-uuid/role')).statusCode).toBe(404);
  });
});

describe('retention, deletion and export', () => {
  it('old conversations go, with every copy of their text; recent ones and other tenants stay', async () => {
    const s = await Scenario.create(db(), harbor, ['service_outage']);
    const [old] = await s.add([{ startedAt: '2026-06-01T00:00:00Z', topic: 'service_outage', quote: 'Old secret quote.' }]);
    const [recent] = await s.add([{ startedAt: '2026-12-01T00:00:00Z', topic: 'service_outage', quote: 'Recent quote.' }]);
    const foreign = await Scenario.create(db(), cedar, ['service_outage']);
    await foreign.add([{ startedAt: '2026-06-01T00:00:00Z', topic: 'service_outage', quote: 'Cedar quote.' }]);
    const evidence = [old, recent].map((conversationId, i) => ({ conversationId, externalId: 'x', segmentId: 's', quote: i ? 'Recent quote.' : 'Old secret quote.' }));
    await db().insight.create({ data: { organizationId: harbor.organizationId, taxonomyVersionId: s.taxonomyVersionId, kind: 'topic_rising', title: 't', description: 'd', status: 'confirmed', basis: {}, evidence, dedupeKey: 'k' } });
    const token = await login(demo.app, HARBOR.viewer);
    const thread = (await post(demo.app, '/v1/chat/threads', {}, token)).json<{ id: string }>().id;
    await db().chatMessage.create({ data: { organizationId: harbor.organizationId, threadId: thread, role: 'assistant', content: 'Example: Old secret quote. [e1]', toolResults: [{ id: 'r1', evidence: [{ id: 'e1', ...evidence[0] }] }] } });
    const admin = await login(demo.app, HARBOR.admin);
    expect((await post(demo.app, '/v1/organization/retention', { days: 90 }, admin)).json()).toEqual({ days: 90 });

    const now = new Date('2026-12-20T00:00:00Z');
    expect((await applyRetention(db(), { now, batch: 1 })).conversations).toBe(1);
    expect((await applyRetention(db(), { now })).conversations).toBe(0);
    const everything = JSON.stringify(await Promise.all([db().conversation.findMany(), db().transcriptSegment.findMany(), db().evidenceSpan.findMany(), db().insight.findMany(), db().chatMessage.findMany()]));
    expect(everything).not.toContain('Old secret quote');
    expect(everything).toContain('Recent quote.');
    expect(everything).toContain('Cedar quote.');
    expect(everything).toContain(REMOVED_ANSWER);
    expect(await db().auditEvent.count({ where: { action: 'retention_applied' } })).toBe(1);
  });

  it('one conversation can be deleted on request, by an administrator of its own organization only', async () => {
    const [id] = await (await Scenario.create(db(), harbor, ['service_outage'])).add([{ startedAt: '2026-12-01T00:00:00Z', topic: 'service_outage' }]);
    expect((await post(demo.app, `/v1/conversations/${id}/delete`, {}, await login(demo.app, HARBOR.analyst))).statusCode).toBe(403);
    expect((await post(demo.app, `/v1/conversations/${id}/delete`, {}, await login(demo.app, 'admin@cedarridge.example').catch(() => 'none'))).statusCode).toBeGreaterThanOrEqual(401);
    const admin = await login(demo.app, HARBOR.admin);
    expect((await post(demo.app, `/v1/conversations/${id}/delete`, {}, admin)).statusCode).toBe(204);
    expect((await post(demo.app, `/v1/conversations/${id}/delete`, {}, admin)).statusCode).toBe(404);
    expect(await db().transcriptSegment.count()).toBe(0);
  });

  it('the export holds the organization’s data, no credentials, no paths and nothing of another tenant', async () => {
    const s = await Scenario.create(db(), harbor, ['service_outage']);
    await s.add(times(230, { startedAt: '2026-12-01T00:00:00Z', topic: 'service_outage', quote: 'Harbor quote.' }));
    await (await Scenario.create(db(), cedar, ['service_outage'])).add([{ startedAt: '2026-12-01T00:00:00Z', topic: 'service_outage', quote: 'Cedar quote.' }]);
    const res = await get(demo.app, await login(demo.app, HARBOR.admin), '/v1/organization/export');
    expect(res.statusCode).toBe(200);
    const rows = res.body.trim().split('\n').map((l) => JSON.parse(l) as { type: string });
    expect(rows.filter((r) => r.type === 'conversation')).toHaveLength(230);
    expect(rows.filter((r) => r.type === 'extraction')).toHaveLength(230);
    expect(res.body).not.toMatch(/Cedar quote|tokenHash|passwordHash|storagePath|cedar/i);
  });

  it('deleting an organization needs its name, removes everything of it, and only of it', async () => {
    const a = await acme();
    const viewer = await member(a.admin, 'v@acme.test', 'viewer');
    await (await Scenario.create(db(), { organizationId: a.organizationId, slug: 'acme', users: {} }, ['service_outage'])).add(times(3, { startedAt: '2026-12-01T00:00:00Z', topic: 'service_outage' }));
    const before = await db().user.count({ where: { isDemo: true } });
    expect((await post(real.app, '/v1/organization/delete', { confirm: 'acm' }, a.admin)).statusCode).toBe(422);
    expect((await post(real.app, '/v1/organization/delete', { confirm: 'acme' }, a.admin)).statusCode).toBe(204);
    const tables = await db().$queryRaw<Array<{ table_name: string }>>`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'organization_id'`;
    for (const { table_name } of tables) expect((await db().$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "${table_name}" WHERE organization_id = '${a.organizationId}'::uuid`))[0]!.n, table_name).toBe(0);
    expect(await db().user.count({ where: { email: { endsWith: '@acme.test' } } })).toBe(0);
    expect(await db().user.count({ where: { isDemo: true } })).toBe(before);
    expect((await get(real.app, viewer, '/v1/me')).statusCode).toBe(401);
    expect((await get(demo.app, await login(demo.app, CEDAR.analyst), '/v1/me')).statusCode).toBe(200);
  });
  it('the shared demo organizations cannot be deleted, even by their administrator', async () => {
    const admin = await login(demo.app, HARBOR.admin);
    const before = await db().organization.count();
    expect((await post(demo.app, '/v1/organization/delete', { confirm: 'harborview' }, admin)).statusCode).toBe(403);
    expect(await db().organization.count()).toBe(before);
  });
});

describe('rate limits across processes', () => {
  it('two API processes share one allowance through Redis, and serve without it', async () => {
    const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:6390';
    const path = `/v1/auth/mode?${randomBytes(4).toString('hex')}`;
    const env = { NODE_ENV: 'development', REDIS_URL: url, RATE_LIMIT_MAX: '6', TRUST_PROXY: '1' };
    const apps = await Promise.all([createTestApp(env), createTestApp(env)]);
    // A client address of its own, taken from the one trusted proxy hop.
    const ip = `203.0.113.${1 + (randomBytes(1)[0]! % 250)}`;
    const codes: number[] = [];
    for (let i = 0; i < 10; i++) codes.push((await apps[i % 2]!.app.inject({ url: path, headers: { 'x-forwarded-for': ip } })).statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(6);
    const redis = new Redis(url);
    const keys = await redis.keys(`cie-rl:*${ip}*`);
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
    await Promise.all(apps.map((a) => a.app.close()));
    const down = await createTestApp({ ...env, REDIS_URL: 'redis://127.0.0.1:1' });
    expect((await down.app.inject({ url: path })).statusCode).toBe(200);
    await down.app.close();
  });
});

it('a session created directly for a demo user is refused in password mode', async () => {
  const user = Object.values(harbor.users)[0]!;
  const { token } = await createSession(db(), { userId: user.userId, organizationId: harbor.organizationId, ttlMs: 60_000 });
  expect((await get(real.app, token, '/v1/me')).statusCode).toBe(401);
});
