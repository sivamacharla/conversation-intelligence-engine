import { transitionBatch, transitionRun, transitionTask, type SeededTenant } from '@cie/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, db, get, HARBOR, login, resetData, smokeJsonl, smokeManifest, upload } from './helpers';

let app: FastifyInstance;
let token: string;
let tenants: Record<string, SeededTenant>;
let batchId: string;

interface Summary {
  id: string;
  startedAt: string;
  product: string | null;
  region: string | null;
  team: string | null;
  preview: string;
}

beforeAll(async () => {
  ({ app } = await createTestApp());
  tenants = await resetData();
  token = await login(app, HARBOR.analyst);
  const res = await upload(app, { token, fileName: 'smoke.jsonl', content: smokeJsonl() });
  batchId = res.json<{ batch: { id: string } }>().batch.id;
});
afterAll(async () => {
  await app.close();
});

const list = async (query: string) => (await get(app, token, `/v1/conversations?${query}`)).json<{ items: Summary[]; nextCursor: string | null }>();

describe('conversation list', () => {
  it('pages through every conversation once, newest first, with keyset cursors', async () => {
    const seen: Summary[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await list(`limit=10${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...page.items);
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 50);
    const { accepted } = smokeManifest().expected;
    expect(seen).toHaveLength(accepted);
    expect(new Set(seen.map((s) => s.id)).size).toBe(accepted);
    expect(pages).toBe(Math.ceil(accepted / 10));
    const times = seen.map((s) => Date.parse(s.startedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it('filters by product, region, team, time window and text, and facets agree with the data', async () => {
    const facets = (await get(app, token, '/v1/conversations/facets')).json<{
      total: number;
      products: Array<{ value: string | null; count: number }>;
      dateRange: { min: string; max: string };
    }>();
    expect(facets.total).toBe(smokeManifest().expected.accepted);
    expect(facets.products.reduce((sum, f) => sum + f.count, 0)).toBe(facets.total);

    const top = facets.products.find((f) => f.value !== null)!;
    const byProduct = await list(`product=${encodeURIComponent(top.value!)}&limit=100`);
    expect(byProduct.items).toHaveLength(top.count);
    expect(byProduct.items.every((i) => i.product === top.value)).toBe(true);

    const west = await list('region=West&team=Billing%20Support&limit=100');
    expect(west.items.every((i) => i.region === 'West' && i.team === 'Billing Support')).toBe(true);

    const from = '2026-10-01T00:00:00Z';
    const to = '2026-11-01T00:00:00Z';
    const october = await list(`from=${from}&to=${to}&limit=100`);
    expect(october.items.length).toBeGreaterThan(0);
    expect(october.items.every((i) => i.startedAt >= from && i.startedAt < to)).toBe(true);

    const search = await list('q=late%20fee&limit=100');
    expect(search.items.length).toBeGreaterThan(0);
    const none = await list('q=zzzz-not-present&limit=100');
    expect(none.items).toEqual([]);
  });

  it('validates query parameters', async () => {
    expect((await get(app, token, '/v1/conversations?limit=1000')).statusCode).toBe(422);
    expect((await get(app, token, '/v1/conversations?batchId=not-a-uuid')).statusCode).toBe(422);
    expect((await get(app, token, '/v1/conversations?from=yesterday')).statusCode).toBe(422);
    expect((await get(app, token, '/v1/conversations?cursor=tampered')).statusCode).toBe(422);
    expect((await get(app, token, '/v1/conversations?q=a')).statusCode).toBe(422);
  });
});

describe('conversation detail', () => {
  it('returns ordered segments whose offsets index into the stored transcript', async () => {
    const [first] = (await list(`batchId=${batchId}&limit=5`)).items;
    const detail = (await get(app, token, `/v1/conversations/${first!.id}`)).json<{
      transcriptText: string;
      segments: Array<{ index: number; text: string; charStart: number; charEnd: number }>;
      versions: { redaction: string };
      batchId: string;
    }>();
    expect(detail.batchId).toBe(batchId);
    // Remediation (D5) changed the masking rules, so the redaction version moved to redact-v2.
    expect(detail.versions.redaction).toBe('redact-v2');
    detail.segments.forEach((s, i) => {
      expect(s.index).toBe(i);
      expect(detail.transcriptText.slice(s.charStart, s.charEnd)).toBe(s.text);
    });
  });

  it('answers 404 for missing and malformed ids', async () => {
    expect((await get(app, token, '/v1/conversations/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await get(app, token, '/v1/conversations/not-a-uuid')).statusCode).toBe(404);
  });
});

describe('durable state machines (compare-and-set)', () => {
  it('a finished batch cannot be moved again, and an illegal jump changes nothing', async () => {
    const target = { id: batchId, organizationId: tenants.harborview!.organizationId };
    expect(await transitionBatch(db(), target, 'processing')).toBe(false);
    expect(await transitionBatch(db(), target, 'failed')).toBe(false);
    const batch = await db().ingestionBatch.findUniqueOrThrow({ where: { id: batchId } });
    expect(batch.status).toBe('completed_with_errors');
  });

  it('exactly one of many concurrent writers wins a transition', async () => {
    const organizationId = tenants.harborview!.organizationId;
    const fresh = await db().ingestionBatch.create({
      data: { organizationId, schemaVersion: 'cie.v1', parserVersion: 'parse-v1', redactionVersion: 'redact-v1' },
    });
    const results = await Promise.all(Array.from({ length: 8 }, () => transitionBatch(db(), { id: fresh.id, organizationId }, 'processing')));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('a transition scoped to the wrong tenant updates nothing', async () => {
    const target = { id: batchId, organizationId: tenants['cedar-ridge']!.organizationId };
    expect(await transitionBatch(db(), target, 'failed')).toBe(false);
  });

  it('agent runs and tasks follow their machines, and a task lease guards its owner', async () => {
    const organizationId = tenants.harborview!.organizationId;
    const run = await db().agentRun.create({
      data: { organizationId, batchId, kind: 'analysis', idempotencyKey: 'run-1', schemaVersion: 'cie.v1' },
    });
    const runTarget = { id: run.id, organizationId };
    expect(await transitionRun(db(), runTarget, 'succeeded')).toBe(false);
    expect(await transitionRun(db(), runTarget, 'running')).toBe(true);
    expect(await transitionRun(db(), runTarget, 'succeeded')).toBe(true);
    expect(await transitionRun(db(), runTarget, 'running')).toBe(false);

    const task = await db().agentTask.create({
      data: { organizationId, runId: run.id, stage: 'classify', idempotencyKey: 'task-1', input: {}, schemaVersion: 'cie.v1' },
    });
    const taskTarget = { id: task.id, organizationId };
    expect(await transitionTask(db(), taskTarget, 'leased', { leaseOwner: 'worker-a', leaseExpiresAt: new Date(Date.now() + 30_000) })).toBe(true);
    expect(await transitionTask(db(), { ...taskTarget, leaseOwner: 'worker-b' }, 'running')).toBe(false);
    expect(await transitionTask(db(), { ...taskTarget, leaseOwner: 'worker-a' }, 'running')).toBe(true);
  });

  it('CHECK constraints reject impossible counters', async () => {
    const organizationId = tenants.harborview!.organizationId;
    await expect(
      db().ingestionBatch.create({
        data: {
          organizationId,
          schemaVersion: 'cie.v1',
          parserVersion: 'parse-v1',
          redactionVersion: 'redact-v1',
          totalRows: 1,
          acceptedCount: 2,
        },
      }),
    ).rejects.toThrow();
  });
});

describe('fresh migration', () => {
  it('the test database was rebuilt from the committed migrations alone', async () => {
    const rows = await db().$queryRaw<Array<{ migration_name: string; finished_at: Date | null }>>`
      SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY migration_name`;
    // Remediation added three migrations (ingestion_recovery, segment_redaction_spans, received_fingerprint),
    // milestone 2 added analysis and the Phase 3 audit added reliability; the list is still exact.
    expect(rows.map((r) => r.migration_name)).toEqual([
      '20261220000000_init',
      '20261220000100_agent_run_batch_tenant_fk',
      '20261221000000_ingestion_recovery',
      '20261221000100_segment_redaction_spans',
      '20261222000000_received_fingerprint',
      '20261223000000_analysis',
      '20261224000000_reliability',
      '20261224000100_intelligence',
      '20261224000200_llm_calls_outside_runs',
      '20261226000000_grounding_and_recovery',
      '20261226000100_spending_limits',
      '20261226000200_accounts_and_retention',
      '20261226000300_audio_and_job_control',
      '20261226000400_search_and_analytics_indexes',
      '20261227000000_deletion_markers',
    ]);
    expect(rows.every((r) => r.finished_at !== null)).toBe(true);
  });
});
