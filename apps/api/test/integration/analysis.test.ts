import { mockHandlers } from '@cie/agents';
import {
  AnalysisRunDetailDto,
  AnalysisRunDto,
  ConversationDetailDto,
  ExtractionDto,
  pageSchema,
  TaxonomyDetailDto,
  TaxonomyDto,
  TopicConversationDto,
} from '@cie/contracts';
import type { SeededTenant } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import { MockProvider } from '@cie/providers';
import { drainTasks } from '@cie/worker';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CEDAR, createTestApp, db, get, HARBOR, login, resetData, smokeJsonl, smokeLabels, upload, type TestApp } from './helpers';

let t: TestApp;
let app: FastifyInstance;
let tenants: Record<string, SeededTenant>;
let analyst: string;
let viewer: string;
let admin: string;
let other: string;
const quiet = createLogger({ name: 'drain-test', level: 'silent', scrub: scrubPii });

const post = (token: string, url: string, payload: unknown, key?: string) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers: { authorization: `Bearer ${token}`, ...(key ? { 'idempotency-key': key } : {}) } });

async function uploadSmoke(token: string): Promise<string> {
  const res = await upload(app, { token, fileName: 'smoke.jsonl', content: smokeJsonl() });
  expect(res.statusCode).toBe(201);
  return res.json<{ batch: { id: string } }>().batch.id;
}

beforeAll(async () => {
  t = await createTestApp();
  app = t.app;
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  tenants = await resetData();
  [analyst, viewer, admin, other] = await Promise.all([login(app, HARBOR.analyst), login(app, HARBOR.viewer), login(app, HARBOR.admin), login(app, CEDAR.analyst)]);
});

describe('POST /v1/analysis/runs', () => {
  it('requires the analysis:run permission, an Idempotency-Key and a valid body', async () => {
    await uploadSmoke(analyst);
    expect((await post(viewer, '/v1/analysis/runs', { scope: { latest: 5 } }, 'key-viewer-1')).statusCode).toBe(403);
    expect((await post(analyst, '/v1/analysis/runs', { scope: { latest: 5 } })).statusCode).toBe(422);
    expect((await post(analyst, '/v1/analysis/runs', { scope: { latest: 5 } }, 'short')).statusCode).toBe(422);
    for (const body of [{}, { scope: { latest: 0 } }, { scope: { latest: 501 } }, { scope: { latest: 5 }, extra: true }, { scope: { latest: 5, batchId: 'x' } }, { scope: { latest: 5 }, budget: { maxRequests: 0 } }, { scope: { latest: 5 }, options: { criticRounds: 9 } }]) {
      expect((await post(analyst, '/v1/analysis/runs', body, `key-invalid-${JSON.stringify(body).length}`)).statusCode, JSON.stringify(body)).toBe(422);
    }
    const cookieOnly = await app.inject({ method: 'POST', url: '/v1/analysis/runs', payload: { scope: { latest: 5 } }, headers: { cookie: `cie_session=${analyst}`, 'idempotency-key': 'key-cookie-1' } });
    expect([401, 403]).toContain(cookieOnly.statusCode);
  });

  it('is idempotent: same key and body replays the run, a different body is refused', async () => {
    await uploadSmoke(analyst);
    const first = await post(analyst, '/v1/analysis/runs', { scope: { latest: 10 } }, 'run-key-0001');
    expect(first.statusCode).toBe(202);
    const run = AnalysisRunDetailDto.parse(first.json<{ run: unknown }>().run);
    expect(run).toMatchObject({ status: 'queued', conversations: 10, provider: 'mock', budget: { usedRequests: 0 } });
    expect(run.tasks).toEqual([{ stage: 'discover', status: 'pending', count: 1 }]);
    const again = await post(analyst, '/v1/analysis/runs', { scope: { latest: 10 } }, 'run-key-0001');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ replayed: true, run: { id: run.id } });
    const different = await post(analyst, '/v1/analysis/runs', { scope: { latest: 11 } }, 'run-key-0001');
    expect(different.statusCode).toBe(409);
    expect(different.json()).toMatchObject({ error: { code: 'idempotency_key_reused' } });
    // Concurrent duplicates create one run.
    const racers = await Promise.all(Array.from({ length: 6 }, () => post(analyst, '/v1/analysis/runs', { scope: { latest: 3 } }, 'run-key-race')));
    expect(new Set(racers.map((r) => r.json<{ run: { id: string } }>().run.id)).size).toBe(1);
    expect(await db().agentRun.count({ where: { idempotencyKey: 'run-key-race' } })).toBe(1);
  });

  it("refuses another tenant's batch, conversations and taxonomy without revealing them", async () => {
    const foreignBatch = await uploadSmoke(other);
    await uploadSmoke(analyst);
    const foreign = await db().conversation.findMany({ where: { organizationId: tenants['cedar-ridge']!.organizationId }, take: 3, select: { id: true } });
    expect((await post(analyst, '/v1/analysis/runs', { scope: { batchId: foreignBatch } }, 'run-key-xb01')).statusCode).toBe(404);
    const byIds = await post(analyst, '/v1/analysis/runs', { scope: { conversationIds: foreign.map((f) => f.id) } }, 'run-key-xc01');
    expect(byIds.statusCode).toBe(422);
    expect(byIds.body).not.toContain(foreign[0]!.id);
    // Unknown IDs and another tenant's IDs get the same answer.
    const missing = await post(analyst, '/v1/analysis/runs', { scope: { conversationIds: [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()] } }, 'run-key-xc02');
    expect(missing.statusCode).toBe(422);
    expect(missing.json<{ error: { message: string } }>().error.message).toBe(byIds.json<{ error: { message: string } }>().error.message);
    // Build a taxonomy in the other tenant, then try to use it.
    const theirs = await post(other, '/v1/analysis/runs', { scope: { latest: 10 }, options: { sampleSize: 10 } }, 'run-key-xt01');
    await drainTasks({ prisma: db(), logger: quiet, runId: theirs.json<{ run: { id: string } }>().run.id });
    const taxonomy = await db().taxonomyVersion.findFirstOrThrow({ where: { organizationId: tenants['cedar-ridge']!.organizationId } });
    expect((await post(analyst, '/v1/analysis/runs', { scope: { latest: 5 }, taxonomyVersionId: taxonomy.id }, 'run-key-xt02')).statusCode).toBe(404);
    expect(await db().agentRun.count({ where: { organizationId: tenants.harborview!.organizationId } })).toBe(0);
  });

  it('is rate limited per client', async () => {
    const limited = await createTestApp({ RATE_LIMIT_ANALYSIS_RUNS_PER_MIN: '2' });
    try {
      const token = await login(limited.app, HARBOR.analyst);
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await limited.app.inject({ method: 'POST', url: '/v1/analysis/runs', payload: { scope: { latest: 1 } }, headers: { authorization: `Bearer ${token}`, 'idempotency-key': `rate-key-000${i}` } });
        statuses.push(res.statusCode);
      }
      // No conversations yet, so allowed requests fail validation; the third and fourth are throttled.
      expect(statuses).toEqual([422, 422, 429, 429]);
    } finally {
      await limited.app.close();
    }
  });

  it('a cost limit is accepted only for a priced model, and its spend is reported', async () => {
    await uploadSmoke(analyst);
    const unpriced = await post(analyst, '/v1/analysis/runs', { scope: { latest: 5 }, budget: { maxRequests: 50, maxTokens: 50_000, maxCostUsd: 1 } }, 'cost-key-0001');
    expect(unpriced.statusCode).toBe(422);
    expect(unpriced.json()).toMatchObject({ error: { message: 'No price is configured for model mock-rules-v1, so a cost limit cannot be enforced.' } });
    const priced = await createTestApp({ LLM_PRICES: JSON.stringify({ 'mock-rules-v1': { inputPerMTok: 1, outputPerMTok: 2 } }) });
    try {
      const token = await login(priced.app, HARBOR.analyst);
      const res = await priced.app.inject({ method: 'POST', url: '/v1/analysis/runs', payload: { scope: { latest: 5 }, budget: { maxRequests: 50, maxTokens: 50_000, maxCostUsd: 1 } }, headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'cost-key-0002' } });
      expect(res.statusCode).toBe(202);
      expect(AnalysisRunDetailDto.parse(res.json<{ run: unknown }>().run).budget).toMatchObject({ maxCostUsd: 1, usedCostUsd: 0 });
    } finally {
      await priced.app.close();
    }
    const bad = await createTestApp({ LLM_PRICES: '{"m": {"inputPerMTok": -1, "outputPerMTok": 1}}' }).catch((e: unknown) => e as Error);
    expect((bad as Error).message).toMatch(/LLM_PRICES/);
  });

  it('a run on a paid provider must state an explicit budget (and the API itself never calls the provider)', async () => {
    const paid = await createTestApp({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test-not-real', OPENAI_MODEL: 'configured-model', OPENAI_BASE_URL: 'http://127.0.0.1:1', LLM_PRICES: '{"configured-model":{"inputPerMTok":1,"outputPerMTok":1}}' });
    try {
      const token = await login(paid.app, HARBOR.analyst);
      await upload(paid.app, { token, fileName: 'smoke.jsonl', content: smokeJsonl() });
      const send = (payload: unknown, key: string) => paid.app.inject({ method: 'POST', url: '/v1/analysis/runs', payload: payload as object, headers: { authorization: `Bearer ${token}`, 'idempotency-key': key } });
      const noBudget = await send({ scope: { latest: 5 } }, 'paid-key-0001');
      expect(noBudget.statusCode).toBe(422);
      expect(noBudget.json()).toMatchObject({ error: { message: 'A run on a paid model provider must set an explicit budget.' } });
      // Paid calls also need spending limits, which only an administrator can set.
      expect((await send({ scope: { latest: 5 }, budget: { maxRequests: 10, maxTokens: 20_000 } }, 'paid-key-0002')).statusCode).toBe(403);
      await paid.app.inject({ method: 'POST', url: '/v1/usage/limits', payload: { dailyCostUsd: 1, monthlyCostUsd: 1 }, headers: { authorization: `Bearer ${await login(paid.app, HARBOR.admin)}` } });
      const withBudget = await send({ scope: { latest: 5 }, budget: { maxRequests: 10, maxTokens: 20_000 } }, 'paid-key-0002');
      expect(withBudget.statusCode).toBe(202);
      expect(withBudget.json()).toMatchObject({ run: { provider: 'openai', budget: { maxRequests: 10, maxTokens: 20_000 } } });
      expect(paid.logs.join('')).not.toContain('sk-test-not-real');
      expect(await db().llmCall.count()).toBe(0);
    } finally {
      await paid.app.close();
    }
  });
});

describe('analysis results', () => {
  it('serves runs, taxonomies, topics and evidence-backed extractions that match the contracts', async () => {
    const batchId = await uploadSmoke(analyst);
    const created = await post(analyst, '/v1/analysis/runs', { scope: { batchId }, options: { sampleSize: 40 } }, 'run-key-full');
    const runId = created.json<{ run: { id: string } }>().run.id;
    const outcomes = await drainTasks({ prisma: db(), logger: quiet, runId, provider: new MockProvider({ handlers: mockHandlers }) });
    expect(outcomes.every((o) => o === 'succeeded')).toBe(true);

    const detail = AnalysisRunDetailDto.parse((await get(app, viewer, `/v1/analysis/runs/${runId}`)).json());
    const conversations = await db().conversation.count({ where: { batchId } });
    expect(detail).toMatchObject({ status: 'succeeded', conversations, summary: { conversations, failed: 0 } });
    expect(detail.usage.calls).toBe(detail.budget.usedRequests);
    expect(detail.usage.estimated).toBe(true);
    expect(detail.summary!.topics.reduce((n, x) => n + x.conversations, 0)).toBe(conversations);
    const list = pageSchema(AnalysisRunDto).parse((await get(app, viewer, '/v1/analysis/runs')).json());
    expect(list.items.map((r) => r.id)).toEqual([runId]);

    const taxonomies = pageSchema(TaxonomyDto).parse((await get(app, viewer, '/v1/analysis/taxonomies')).json());
    expect(taxonomies.items).toHaveLength(1);
    const taxonomy = TaxonomyDetailDto.parse((await get(app, viewer, `/v1/analysis/taxonomies/${taxonomies.items[0]!.id}`)).json());
    expect(taxonomy.topics.reduce((n, x) => n + x.conversations, 0)).toBe(conversations);
    const top = taxonomy.topics[0]!;
    const topicPage = pageSchema(TopicConversationDto).parse((await get(app, viewer, `/v1/analysis/topics/${top.id}/conversations?limit=5`)).json());
    expect(topicPage.items.length).toBeGreaterThan(0);
    expect(topicPage.items.length).toBeLessThanOrEqual(5);

    // Every evidence quote is the exact text of its segment at its offsets, as the API serves both.
    const conversationId = topicPage.items[0]!.conversationId;
    const extraction = ExtractionDto.parse((await get(app, viewer, `/v1/analysis/conversations/${conversationId}/extraction`)).json());
    const convo = ConversationDetailDto.parse((await get(app, viewer, `/v1/conversations/${conversationId}`)).json());
    let checked = 0;
    for (const field of Object.values(extraction.fields)) {
      for (const e of field.evidence) {
        const segment = convo.segments.find((s) => s.id === e.segmentId)!;
        expect(segment.index).toBe(e.segmentIndex);
        expect(segment.text.slice(e.start, e.end)).toBe(e.quote);
        checked++;
      }
      if (field.status === 'not_mentioned') expect(field.evidence).toEqual([]);
    }
    expect(checked).toBeGreaterThan(0);

    // No planted personal data anywhere in the analysis responses.
    const planted = smokeLabels().flatMap((l) => l.planted_pii).filter((p) => p.length >= 6);
    const served = JSON.stringify([detail, taxonomy, topicPage, extraction]);
    for (const p of planted) expect(served).not.toContain(p);

    // The other tenant sees none of it.
    for (const url of [`/v1/analysis/runs/${runId}`, `/v1/analysis/taxonomies/${taxonomy.id}`, `/v1/analysis/topics/${top.id}/conversations`, `/v1/analysis/conversations/${conversationId}/extraction`]) {
      expect((await get(app, other, url)).statusCode, url).toBe(404);
    }
    expect(pageSchema(AnalysisRunDto).parse((await get(app, other, '/v1/analysis/runs')).json()).items).toEqual([]);
    expect((await get(app, viewer, '/v1/analysis/runs/not-a-uuid')).statusCode).toBe(404);
  });

  it('cancel stops a queued run once; replay is admin-only and only for dead-lettered tasks', async () => {
    await uploadSmoke(analyst);
    const runId = (await post(analyst, '/v1/analysis/runs', { scope: { latest: 10 } }, 'run-key-cancel')).json<{ run: { id: string } }>().run.id;
    expect((await post(viewer, `/v1/analysis/runs/${runId}/cancel`, {})).statusCode).toBe(403);
    const cancelled = await post(analyst, `/v1/analysis/runs/${runId}/cancel`, {});
    expect(cancelled.statusCode).toBe(200);
    expect(AnalysisRunDetailDto.parse(cancelled.json())).toMatchObject({ status: 'cancelled', cancelRequested: true, tasks: [{ stage: 'discover', status: 'cancelled', count: 1 }] });
    expect((await post(analyst, `/v1/analysis/runs/${runId}/cancel`, {})).statusCode).toBe(409);
    expect((await post(other, `/v1/analysis/runs/${runId}/cancel`, {})).statusCode).toBe(404);
    expect(await drainTasks({ prisma: db(), logger: quiet, runId })).toEqual([]);

    const task = await db().agentTask.findFirstOrThrow({ where: { runId } });
    expect((await post(analyst, `/v1/analysis/tasks/${task.id}/replay`, {})).statusCode).toBe(403);
    expect((await post(admin, `/v1/analysis/tasks/${task.id}/replay`, {})).statusCode).toBe(409);
    expect((await post(admin, `/v1/analysis/tasks/${crypto.randomUUID()}/replay`, {})).statusCode).toBe(404);
  });

  it('a conversation that was never analysed has no extraction', async () => {
    await uploadSmoke(analyst);
    const c = await db().conversation.findFirstOrThrow({ where: { organizationId: tenants.harborview!.organizationId } });
    const res = await get(app, viewer, `/v1/analysis/conversations/${c.id}/extraction`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'not_found', message: 'This conversation has not been analysed yet.' } });
  });
});
