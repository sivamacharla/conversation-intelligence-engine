import type { SeededTenant } from '@cie/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CEDAR, createTestApp, db, get, HARBOR, jsonl, login, multipartBody, resetData, row, upload } from './helpers';

let app: FastifyInstance;
let tenants: Record<string, SeededTenant>;

beforeAll(async () => {
  ({ app } = await createTestApp());
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  tenants = await resetData();
});

const PROTECTED: Array<[string, string]> = [
  ['GET', '/v1/me'],
  ['GET', '/v1/ingestion/limits'],
  ['GET', '/v1/ingestion/batches'],
  ['GET', '/v1/ingestion/batches/00000000-0000-4000-8000-000000000000'],
  ['GET', '/v1/ingestion/batches/00000000-0000-4000-8000-000000000000/rejections'],
  ['POST', '/v1/ingestion/batches'],
  ['GET', '/v1/conversations'],
  ['GET', '/v1/conversations/facets'],
  ['GET', '/v1/conversations/00000000-0000-4000-8000-000000000000'],
  ['POST', '/v1/auth/logout'],
];

describe('authentication', () => {
  it.each(PROTECTED)('%s %s returns 401 without a session', async (method, url) => {
    const res = await app.inject({ method: method as 'GET', url });
    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('unauthenticated');
  });

  it('rejects malformed, unknown, revoked and expired tokens', async () => {
    const auth = (token: string) => app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } });
    expect((await auth('not-a-token')).statusCode).toBe(401);
    expect((await auth('A'.repeat(43))).statusCode).toBe(401);

    const revoked = await login(app, HARBOR.analyst);
    expect((await auth(revoked)).statusCode).toBe(200);
    const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { authorization: `Bearer ${revoked}` } });
    expect(logout.statusCode).toBe(204);
    expect((await auth(revoked)).statusCode).toBe(401);

    const expired = await login(app, HARBOR.analyst);
    await db().session.updateMany({ where: { revokedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await auth(expired)).statusCode).toBe(401);
  });

  it('re-reads the role on every request: removing the membership revokes access at once', async () => {
    const token = await login(app, HARBOR.analyst);
    expect((await get(app, token, '/v1/me')).statusCode).toBe(200);
    await db().membership.deleteMany({ where: { userId: tenants.harborview!.users[HARBOR.analyst]!.userId } });
    expect((await get(app, token, '/v1/me')).statusCode).toBe(401);
  });

  it('demo login: validates input and refuses non-demo users', async () => {
    const bad = await app.inject({ method: 'POST', url: '/v1/auth/demo-login', payload: { email: 'nope' } });
    expect(bad.statusCode).toBe(422);
    const unknown = await app.inject({ method: 'POST', url: '/v1/auth/demo-login', payload: { email: 'someone@else.example' } });
    expect(unknown.statusCode).toBe(401);

    const user = await db().user.create({ data: { email: 'real@harborview.example', displayName: 'Real', isDemo: false } });
    await db().membership.create({ data: { userId: user.id, organizationId: tenants.harborview!.organizationId, role: 'admin' } });
    const nonDemo = await app.inject({ method: 'POST', url: '/v1/auth/demo-login', payload: { email: 'real@harborview.example' } });
    expect(nonDemo.statusCode).toBe(401);
  });

  it('demo login sets an httpOnly SameSite=Strict cookie and only returns a token when asked', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/demo-login', payload: { email: HARBOR.analyst } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('token');
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/cie_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    const stored = await db().session.findFirstOrThrow();
    expect(cookie).not.toContain(stored.tokenHash);
  });

  it('is disabled entirely when DEMO_LOGIN_ENABLED is false', async () => {
    const { app: locked } = await createTestApp({ DEMO_LOGIN_ENABLED: 'false' });
    try {
      expect((await locked.inject({ method: 'POST', url: '/v1/auth/demo-login', payload: { email: HARBOR.analyst } })).statusCode).toBe(404);
      expect((await locked.inject({ method: 'GET', url: '/v1/auth/demo-users' })).statusCode).toBe(404);
    } finally {
      await locked.close();
    }
  });
});

describe('cookie sessions and CSRF', () => {
  it('requires the client header for cookie-authenticated mutations, not for reads or bearer tokens', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/demo-login', payload: { email: HARBOR.analyst } });
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { cookie } })).statusCode).toBe(200);

    const body = multipartBody('a.jsonl', jsonl([row('csrf-1')]));
    const noHeader = await app.inject({ method: 'POST', url: '/v1/ingestion/batches', headers: { ...body.headers, cookie }, payload: body.payload });
    expect(noHeader.statusCode).toBe(403);
    expect(noHeader.json<{ error: { code: string } }>().error.code).toBe('csrf_header_missing');
    expect(await db().ingestionBatch.count()).toBe(0);

    const withHeader = await app.inject({
      method: 'POST',
      url: '/v1/ingestion/batches',
      headers: { ...body.headers, cookie, 'x-cie-client': 'web' },
      payload: body.payload,
    });
    expect(withHeader.statusCode).toBe(201);
  });
});

describe('roles', () => {
  it('viewer can read but not upload; analyst and admin can upload', async () => {
    const viewer = await login(app, HARBOR.viewer);
    expect((await get(app, viewer, '/v1/conversations')).statusCode).toBe(200);
    const denied = await upload(app, { token: viewer, fileName: 'a.jsonl', content: jsonl([row('r-1')]) });
    expect(denied.statusCode).toBe(403);
    expect(denied.json<{ error: { code: string } }>().error.code).toBe('forbidden');
    expect(await db().ingestionBatch.count()).toBe(0);

    const admin = await login(app, HARBOR.admin);
    expect((await upload(app, { token: admin, fileName: 'a.jsonl', content: jsonl([row('r-1')]) })).statusCode).toBe(201);
    const me = (await get(app, viewer, '/v1/me')).json<{ role: string; permissions: string[] }>();
    expect(me.role).toBe('viewer');
    expect(me.permissions).not.toContain('ingestion:create');
  });
});

describe('tenant isolation', () => {
  it('another tenant cannot list, read, filter by, or page into harborview data', async () => {
    const harbor = await login(app, HARBOR.analyst);
    const cedar = await login(app, CEDAR.analyst);
    const res = await upload(app, {
      token: harbor,
      fileName: 'h.jsonl',
      content: jsonl([row('iso-1'), row('iso-2'), { external_id: 'iso-bad', transcript: 'x' }]),
    });
    const batchId = res.json<{ batch: { id: string } }>().batch.id;
    const conversationId = (await db().conversation.findFirstOrThrow({ where: { externalId: 'iso-1' } })).id;

    // Harborview sees its data.
    expect((await get(app, harbor, `/v1/ingestion/batches/${batchId}`)).statusCode).toBe(200);
    expect((await get(app, harbor, `/v1/conversations/${conversationId}`)).statusCode).toBe(200);

    // Cedar Ridge gets 404s and empty lists, indistinguishable from data that does not exist.
    expect((await get(app, cedar, `/v1/ingestion/batches/${batchId}`)).statusCode).toBe(404);
    expect((await get(app, cedar, `/v1/ingestion/batches/${batchId}/rejections`)).statusCode).toBe(404);
    expect((await get(app, cedar, `/v1/conversations/${conversationId}`)).statusCode).toBe(404);
    expect((await get(app, cedar, '/v1/ingestion/batches')).json<{ items: unknown[] }>().items).toEqual([]);
    expect((await get(app, cedar, '/v1/conversations')).json<{ items: unknown[] }>().items).toEqual([]);
    expect((await get(app, cedar, `/v1/conversations?batchId=${batchId}`)).json<{ items: unknown[] }>().items).toEqual([]);
    expect((await get(app, cedar, `/v1/conversations/facets?batchId=${batchId}`)).json<{ total: number }>().total).toBe(0);
    expect((await get(app, cedar, '/v1/conversations?q=bill')).json<{ items: unknown[] }>().items).toEqual([]);

    // Cedar Ridge can store the same external_id without colliding with Harborview's.
    const own = await upload(app, { token: cedar, fileName: 'c.jsonl', content: jsonl([row('iso-1', 'Agent: Cedar\nCustomer: Ridge')]) });
    expect(own.json<{ batch: { counts: { accepted: number } } }>().batch.counts.accepted).toBe(1);
    expect(await db().conversation.count({ where: { externalId: 'iso-1' } })).toBe(2);
  });

  it('the database refuses a child row that points at another tenant\'s parent', async () => {
    const harbor = await login(app, HARBOR.analyst);
    await upload(app, { token: harbor, fileName: 'h.jsonl', content: jsonl([row('fk-1')]) });
    const conversation = await db().conversation.findFirstOrThrow({ where: { externalId: 'fk-1' } });
    await expect(
      db().transcriptSegment.create({
        data: {
          organizationId: tenants['cedar-ridge']!.organizationId,
          conversationId: conversation.id,
          segmentIndex: 99,
          speaker: 'agent',
          text: 'cross-tenant',
          charStart: 0,
          charEnd: 12,
        },
      }),
    ).rejects.toThrow();
    await expect(
      db().agentRun.create({
        data: {
          organizationId: tenants['cedar-ridge']!.organizationId,
          batchId: conversation.batchId,
          kind: 'analysis',
          idempotencyKey: 'cross-tenant-run',
          schemaVersion: 'cie.v1',
        },
      }),
    ).rejects.toThrow();
  });
});

describe('rate limits', () => {
  it('returns 429 with the standard error body once the upload limit is reached', async () => {
    const { app: limited } = await createTestApp({ RATE_LIMIT_UPLOADS_PER_MIN: '2' });
    try {
      const token = await login(limited, HARBOR.analyst);
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) {
        statuses.push((await upload(limited, { token, fileName: 'a.jsonl', content: jsonl([row(`rl-${i}`)]) })).statusCode);
      }
      expect(statuses).toEqual([201, 201, 429]);
      const res = await upload(limited, { token, fileName: 'a.jsonl', content: jsonl([row('rl-x')]) });
      expect(res.json<{ error: { code: string; requestId: string } }>().error).toMatchObject({ code: 'rate_limited' });
      expect(await db().ingestionBatch.count()).toBe(2);
    } finally {
      await limited.close();
    }
  });
});

describe('request hygiene', () => {
  it('echoes a safe x-request-id and replaces an unsafe one', async () => {
    const safe = await app.inject({ method: 'GET', url: '/health/live', headers: { 'x-request-id': 'trace-12345678' } });
    expect(safe.headers['x-request-id']).toBe('trace-12345678');
    const unsafe = await app.inject({ method: 'GET', url: '/health/live', headers: { 'x-request-id': '<script>alert(1)</script>' } });
    expect(unsafe.headers['x-request-id']).not.toContain('<');
  });

  it('only allows configured origins for CORS', async () => {
    const allowed = await app.inject({ method: 'GET', url: '/health/live', headers: { origin: 'http://localhost:5190' } });
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5190');
    const denied = await app.inject({ method: 'GET', url: '/health/live', headers: { origin: 'https://evil.example' } });
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('reports readiness against the real database and returns JSON errors for unknown routes', async () => {
    expect((await app.inject({ method: 'GET', url: '/health/ready' })).json()).toEqual({ status: 'ready', checks: { database: 'ok', storage: 'ok' } });
    const missing = await app.inject({ method: 'GET', url: '/v1/nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json<{ error: { code: string } }>().error.code).toBe('not_found');
  });
});
