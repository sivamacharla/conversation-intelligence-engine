/** Insights, actions (roles), feedback and prompt versions through the API, on real PostgreSQL. */
import { mockHandlers } from '@cie/agents';
import { ActionDetailDto, FeedbackDto, FeedbackSummaryDto, InsightDto } from '@cie/contracts';
import type { SeededTenant } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import { MockProvider } from '@cie/providers';
import { drainTasks } from '@cie/worker';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CEDAR, createTestApp, db, get, HARBOR, login, resetData, smokeJsonl, upload, type TestApp } from './helpers';

let t: TestApp;
let app: FastifyInstance;
let tenants: Record<string, SeededTenant>;
const tok: Record<string, string> = {};
let insightId: string;
let window: { from: string; to: string };
const quiet = createLogger({ name: 'drain-test', level: 'silent', scrub: scrubPii });
const post = (token: string, url: string, payload: unknown = {}) => app.inject({ method: 'POST', url, payload: payload as object, headers: { authorization: `Bearer ${token}` } });

beforeAll(async () => {
  t = await createTestApp();
  app = t.app;
  tenants = await resetData();
  for (const [k, email] of Object.entries({ analyst: HARBOR.analyst, admin: HARBOR.admin, viewer: HARBOR.viewer, approver: 'approver@harborview.example', other: CEDAR.analyst })) tok[k] = await login(app, email);
  await upload(app, { token: tok.analyst!, fileName: 'smoke.jsonl', content: smokeJsonl() });
  const run = await app.inject({ method: 'POST', url: '/v1/analysis/runs', payload: { scope: { latest: 200 }, options: { sampleSize: 60 } }, headers: { authorization: `Bearer ${tok.analyst}`, 'idempotency-key': 'actions-run-0001' } });
  await drainTasks({ prisma: db(), logger: quiet, runId: run.json<{ run: { id: string } }>().run.id, provider: new MockProvider({ handlers: mockHandlers }) });
  const span = await db().conversation.aggregate({ where: { organizationId: tenants.harborview!.organizationId }, _min: { startedAt: true }, _max: { startedAt: true } });
  window = { from: span._min.startedAt!.toISOString(), to: new Date(span._max.startedAt!.getTime() + 1).toISOString() };
  const taxonomy = await db().taxonomyVersion.findFirstOrThrow({ where: { organizationId: tenants.harborview!.organizationId } });
  insightId = (
    await db().insight.create({
      data: { organizationId: tenants.harborview!.organizationId, taxonomyVersionId: taxonomy.id, kind: 'topic_rising', title: 'Rising: Billing dispute', description: 'Billing disputes went from 5 of 50 to 15 of 50.', status: 'confirmed', basis: { ...window, minSupport: 10, topic: 'billing_dispute' }, evidence: [], dedupeKey: 'fixture:api' },
    })
  ).id;
});
afterAll(async () => {
  await app.close();
});

describe('insights', () => {
  it('generation is idempotent and every insight states its numbers and window', async () => {
    const first = await post(tok.analyst!, '/v1/insights/generate', window);
    expect(first.statusCode).toBe(200);
    const items = first.json<{ items: unknown[] }>().items.map((i) => InsightDto.parse(i));
    const again = (await post(tok.analyst!, '/v1/insights/generate', window)).json<{ items: Array<{ id: string }> }>().items;
    expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));
    for (const i of items) expect(i.basis).toMatchObject({ from: window.from, to: window.to });
    expect((await post(tok.viewer!, '/v1/insights/generate', window)).statusCode).toBe(403);
  });
});

describe('actions: roles and decisions', () => {
  it('analysts propose but cannot approve; approvers approve but cannot propose; viewers only read', async () => {
    expect((await post(tok.approver!, `/v1/insights/${insightId}/propose`)).statusCode).toBe(403);
    expect((await post(tok.viewer!, `/v1/insights/${insightId}/propose`)).statusCode).toBe(403);
    const proposed = await post(tok.analyst!, `/v1/insights/${insightId}/propose`);
    expect(proposed.statusCode).toBe(201);
    const action = ActionDetailDto.parse(proposed.json());
    expect(action).toMatchObject({ status: 'pending_approval', actionType: 'internal_task' });
    expect((await post(tok.analyst!, `/v1/actions/${action.id}/approve`)).statusCode).toBe(403);
    expect((await post(tok.viewer!, `/v1/actions/${action.id}/approve`)).statusCode).toBe(403);
    expect((await get(app, tok.viewer!, `/v1/actions/${action.id}`)).statusCode).toBe(200);
    expect((await post(tok.approver!, `/v1/actions/${action.id}/reject`, {})).statusCode).toBe(422);
    const approved = await post(tok.approver!, `/v1/actions/${action.id}/approve`, { note: 'ok' });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ replayed: false, action: { status: 'approved' } });
    expect((await post(tok.admin!, `/v1/actions/${action.id}/approve`)).json()).toMatchObject({ replayed: true });
    expect((await post(tok.analyst!, `/v1/insights/${insightId}/propose`)).statusCode).toBe(409);
    // The planner's model call is in the ledger like every other call.
    expect(await db().llmCall.count({ where: { organizationId: tenants.harborview!.organizationId, runId: null, purpose: 'actions.plan' } })).toBeGreaterThanOrEqual(1);
    expect((await get(app, tok.approver!, '/v1/actions?status=approved')).json<{ items: Array<{ id: string }> }>().items.map((i) => i.id)).toContain(action.id);
  });

  it("another tenant gets 404 for this tenant's insights and actions", async () => {
    const action = (await get(app, tok.viewer!, '/v1/actions')).json<{ items: Array<{ id: string }> }>().items[0]!;
    expect((await get(app, tok.other!, `/v1/actions/${action.id}`)).statusCode).toBe(404);
    expect((await post(tok.other!, `/v1/insights/${insightId}/propose`)).statusCode).toBe(404);
    expect((await get(app, tok.other!, '/v1/insights')).json<{ items: unknown[] }>().items).toEqual([]);
  });
});

describe('feedback and versions', () => {
  it('records feedback with the producing version, redacts corrections, and summarises by version', async () => {
    const e = await db().extraction.findFirstOrThrow({ where: { organizationId: tenants.harborview!.organizationId } });
    const res = await post(tok.viewer!, '/v1/feedback', { targetType: 'extraction_field', targetId: e.id, field: 'sentiment', verdict: 'incorrect', correctedValue: 'negative, call me at 415-555-0199' });
    expect(res.statusCode).toBe(201);
    const fb = FeedbackDto.parse(res.json());
    expect(fb).toMatchObject({ promptVersion: e.schemaVersion, provider: 'mock', model: 'mock-rules-v1' });
    expect(fb.correctedValue).not.toContain('555-0199');
    // The same user updating their verdict replaces it.
    await post(tok.viewer!, '/v1/feedback', { targetType: 'extraction_field', targetId: e.id, field: 'sentiment', verdict: 'correct' });
    expect(await db().feedback.count({ where: { targetId: e.id } })).toBe(1);
    const summary = FeedbackSummaryDto.parse((await get(app, tok.viewer!, '/v1/feedback/summary')).json());
    expect(summary.groups.find((g) => g.targetType === 'extraction_field')).toMatchObject({ total: 1, byVerdict: { correct: 1 }, promptVersion: e.schemaVersion });
  });

  it('validates targets, refuses other tenants, and limits the export to admins', async () => {
    const e = await db().extraction.findFirstOrThrow({ where: { organizationId: tenants.harborview!.organizationId } });
    expect((await post(tok.other!, '/v1/feedback', { targetType: 'extraction_field', targetId: e.id, field: 'intent', verdict: 'correct' })).statusCode).toBe(404);
    expect((await post(tok.viewer!, '/v1/feedback', { targetType: 'extraction_field', targetId: e.id, verdict: 'correct' })).statusCode).toBe(422);
    expect((await post(tok.viewer!, '/v1/feedback', { targetType: 'insight', targetId: insightId, verdict: 'correct', correctedValue: 'x' })).statusCode).toBe(422);
    expect((await get(app, tok.viewer!, '/v1/feedback/export')).statusCode).toBe(403);
    const exported = await get(app, tok.admin!, '/v1/feedback/export');
    expect(exported.statusCode).toBe(200);
    const lines = exported.body.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { field: string; verdict: string });
    expect(lines[0]).toMatchObject({ field: 'sentiment', verdict: 'correct' });
  });

  it('serves prompt versions with hashes, and runs record them', async () => {
    const items = (await get(app, tok.viewer!, '/v1/prompts')).json<{ items: Array<{ agent: string; version: string; sha256: string }> }>().items;
    expect(items.map((i) => i.agent).sort()).toEqual(['action-planner', 'chat-composer', 'chat-planner', 'critic', 'discovery', 'extraction']);
    for (const i of items) expect(i.sha256).toMatch(/^[0-9a-f]{64}$/);
    const run = await db().agentRun.findFirstOrThrow({ where: { organizationId: tenants.harborview!.organizationId } });
    expect((run.config as { prompts: Array<{ agent: string }> }).prompts.map((p) => p.agent)).toEqual(['discovery', 'extraction', 'critic']);
  });
});
