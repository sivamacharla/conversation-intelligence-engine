/**
 * Milestone 3 analytics against real PostgreSQL: every count in the overview is recomputed here
 * independently from the stored rows, and must match exactly. Then statistical behaviour,
 * tenancy, read-only access and input validation.
 */
import { mockHandlers } from '@cie/agents';
import { IntelligenceOverviewDto } from '@cie/contracts';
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
let viewer: string;
let other: string;
let window: { from: string; to: string };
const quiet = createLogger({ name: 'drain-test', level: 'silent', scrub: scrubPii });

beforeAll(async () => {
  t = await createTestApp();
  app = t.app;
  tenants = await resetData();
  const analyst = await login(app, HARBOR.analyst);
  viewer = await login(app, HARBOR.viewer);
  other = await login(app, CEDAR.analyst);
  expect((await upload(app, { token: analyst, fileName: 'smoke.jsonl', content: smokeJsonl() })).statusCode).toBe(201);
  const res = await app.inject({ method: 'POST', url: '/v1/analysis/runs', payload: { scope: { latest: 200 }, options: { sampleSize: 60 } }, headers: { authorization: `Bearer ${analyst}`, 'idempotency-key': 'intel-run-0001' } });
  const runId = res.json<{ run: { id: string } }>().run.id;
  const outcomes = await drainTasks({ prisma: db(), logger: quiet, runId, provider: new MockProvider({ handlers: mockHandlers }) });
  expect(outcomes.every((o) => o === 'succeeded')).toBe(true);
  const span = await db().conversation.aggregate({ where: { organizationId: tenants.harborview!.organizationId }, _min: { startedAt: true }, _max: { startedAt: true } });
  window = { from: span._min.startedAt!.toISOString(), to: new Date(span._max.startedAt!.getTime() + 1).toISOString() };
});
afterAll(async () => {
  await app.close();
});

const overview = async (token: string, params: Record<string, string | number>) => {
  const res = await get(app, token, `/v1/intelligence/overview?${new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)])).toString()}`);
  return { status: res.statusCode, body: res.json<unknown>() };
};

/** The same numbers, recomputed from the raw rows without SQL aggregation. */
async function independent(organizationId: string, from: Date, to: Date) {
  const conversations = await db().conversation.findMany({ where: { organizationId, startedAt: { gte: from, lt: to } }, select: { id: true, product: true, region: true } });
  const extractions = await db().extraction.findMany({ where: { organizationId, conversationId: { in: conversations.map((c) => c.id) } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include: { assignments: { where: { rank: 0 }, include: { topic: true } } } });
  const latest = new Map<string, (typeof extractions)[number]>();
  for (const e of extractions) if (!latest.has(e.conversationId)) latest.set(e.conversationId, e);
  const topics = new Map<string, number>();
  let resolved = 0;
  let resolutionClaims = 0;
  let negative = 0;
  let sentimentClaims = 0;
  for (const e of latest.values()) {
    const key = e.assignments[0]?.topic.key ?? '(none)';
    topics.set(key, (topics.get(key) ?? 0) + 1);
    const f = e.fields as Record<string, { status: string; value: string | null; review: string }>;
    if (f.resolution!.status === 'present' && f.resolution!.review === 'accepted') {
      resolutionClaims++;
      if (f.resolution!.value === 'resolved') resolved++;
    }
    if (f.sentiment!.status === 'present' && f.sentiment!.review === 'accepted') {
      sentimentClaims++;
      if (f.sentiment!.value === 'negative') negative++;
    }
  }
  return { population: conversations.length, analysed: latest.size, topics, resolved, resolutionClaims, negative, sentimentClaims };
}

describe('GET /v1/intelligence/overview', () => {
  it('every count matches an independent computation from the stored rows', async () => {
    const { status, body } = await overview(viewer, window);
    expect(status).toBe(200);
    const o = IntelligenceOverviewDto.parse(body);
    const truth = await independent(tenants.harborview!.organizationId, new Date(window.from), new Date(window.to));
    expect(o.coverage).toMatchObject({ population: truth.population, analysed: truth.analysed });
    expect(o.topics.reduce((n, t) => n + t.current.count, 0)).toBe(truth.analysed);
    for (const t of o.topics) expect(t.current.count).toBe(truth.topics.get(t.key));
    expect(o.resolution.overall).toMatchObject({ numerator: truth.resolved, denominator: truth.resolutionClaims });
    expect(o.sentiment.claims).toBe(truth.sentimentClaims);
    expect(o.sentiment.distribution.find((d) => d.value === 'negative')!.count).toBe(truth.negative);
    expect(o.sentiment.distribution.reduce((n, d) => n + d.count, 0)).toBe(truth.sentimentClaims);
    // Group denominators add up to the overall denominator.
    expect(o.resolution.byProduct.reduce((n, g) => n + g.rate.denominator, 0)).toBe(truth.resolutionClaims);
    expect(o.resolution.byRegion.reduce((n, g) => n + g.rate.denominator, 0)).toBe(truth.resolutionClaims);
  });

  it('is reproducible: the same query gives the same numbers', async () => {
    const a = IntelligenceOverviewDto.parse((await overview(viewer, window)).body);
    const b = IntelligenceOverviewDto.parse((await overview(viewer, window)).body);
    expect({ ...a, generatedAt: '' }).toEqual({ ...b, generatedAt: '' });
  });

  it('every rate carries its denominator and interval; small groups are never called significant or a trend', async () => {
    const o = IntelligenceOverviewDto.parse((await overview(viewer, { ...window, minSupport: 1_000 })).body);
    for (const g of [...o.resolution.byProduct, ...o.resolution.byRegion, ...o.complaints.byProduct]) {
      expect(g.rate.sufficient).toBe(false);
      expect(g.versusRest.significant).toBe(false);
      expect(g.warnings).toContain('below_minimum_support');
      if (g.rate.denominator) expect(g.rate.low!).toBeLessThanOrEqual(g.rate.rate!);
    }
    expect(o.topics.every((t) => t.trend === 'insufficient_data')).toBe(true);
  });

  it('a filter narrows the population exactly', async () => {
    const all = IntelligenceOverviewDto.parse((await overview(viewer, window)).body);
    const product = all.resolution.byProduct[0]!.group;
    const narrowed = IntelligenceOverviewDto.parse((await overview(viewer, { ...window, product })).body);
    const count = await db().conversation.count({ where: { organizationId: tenants.harborview!.organizationId, product, startedAt: { gte: new Date(window.from), lt: new Date(window.to) } } });
    expect(narrowed.coverage.population).toBe(count);
    expect(narrowed.query.product).toBe(product);
  });

  it('a filter value is a parameter, never SQL', async () => {
    const { status, body } = await overview(viewer, { ...window, product: "x' OR '1'='1" });
    expect(status).toBe(200);
    expect(IntelligenceOverviewDto.parse(body).coverage.population).toBe(0);
  });

  it("another tenant gets its own (empty) answer, never this tenant's data", async () => {
    const res = await overview(other, window);
    expect(res.status).toBe(404);
    const taxonomy = await db().taxonomyVersion.findFirstOrThrow({ where: { organizationId: tenants.harborview!.organizationId } });
    expect((await overview(other, { ...window, taxonomyVersionId: taxonomy.id })).status).toBe(404);
  });

  it('validates the window and the minimum support', async () => {
    for (const params of [{ from: window.to, to: window.from }, { from: '2026-01-01T00:00:00Z', to: '2027-06-01T00:00:00Z' }, { ...window, minSupport: 0 }, { from: 'yesterday', to: window.to }, { ...window, extra: 1 }]) {
      expect((await overview(viewer, params)).status, JSON.stringify(params)).toBe(422);
    }
  });
});
