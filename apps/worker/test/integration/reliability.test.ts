/**
 * Phase 3 (2026-12-22 audit), against real PostgreSQL and Redis: database budgets (double settlement,
 * malformed usage, cancelled runs, crashes, overruns, failed calls, money), expired leases, telemetry
 * loss, coverage denominators, evidence integrity and verified topics.
 */
import { mockHandlers } from '@cie/agents';
import { cancelAnalysisRun, claimTask, completeTask, dbBudgetGate, heartbeatTask, LeaseLostError, type SeededTenant } from '@cie/db';
import { MockProvider, ProviderError, type LlmProvider } from '@cie/providers';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearPrefix, createRun, db, ingestSynthetic, resetData, startTestWorker, testConfig, waitForRun, type TestWorker } from './helpers';

let harbor: SeededTenant;
let cedar: SeededTenant;
const workers: TestWorker[] = [];

beforeEach(async () => {
  const tenants = await resetData();
  harbor = tenants.harborview!;
  cedar = tenants['cedar-ridge']!;
});
afterEach(async () => {
  for (const w of workers.splice(0)) {
    await w.stop();
    await clearPrefix(w.config.QUEUE_PREFIX);
  }
});
afterAll(async () => {
  await db().$disconnect();
});

async function runningRun(budget: Record<string, number> = { maxRequests: 100, maxTokens: 100_000 }): Promise<string> {
  await ingestSynthetic(harbor, 5, 401);
  const runId = await createRun(harbor, { scope: { latest: 5 }, options: { sampleSize: 5 }, budget });
  await db().agentRun.update({ where: { id: runId }, data: { status: 'running' } });
  return runId;
}
const counters = (runId: string) => db().agentRun.findUniqueOrThrow({ where: { id: runId }, select: { llmRequests: true, llmTokens: true, llmCostMicros: true } });
const gateFor = (runId: string, extra: Partial<Parameters<typeof dbBudgetGate>[1]> = {}) =>
  dbBudgetGate(db(), { organizationId: harbor.organizationId, runId, maxRequests: 100, maxTokens: 100_000, ...extra });

describe('database budget', () => {
  it('E04: settling a hold twice charges it once', async () => {
    const runId = await runningRun();
    const hold = await gateFor(runId).hold('m', 100, 100);
    await hold.settle('m', { inputTokens: 40, outputTokens: 20, estimated: false });
    await hold.settle('m', { inputTokens: 40, outputTokens: 20, estimated: false });
    await hold.settle('m', null, { kind: 'timeout' });
    expect(await counters(runId)).toMatchObject({ llmRequests: 1, llmTokens: 60 });
  });

  it('E05: malformed usage is charged as the worst case, never lowering the counter', async () => {
    const runId = await runningRun();
    const hold = await gateFor(runId).hold('m', 100, 50);
    await hold.settle('m', { inputTokens: -5_000, outputTokens: Number.NaN, estimated: false });
    expect(await counters(runId)).toMatchObject({ llmRequests: 1, llmTokens: 150 });
  });

  it('a cancelled run reserves nothing more', async () => {
    const runId = await runningRun();
    await gateFor(runId).hold('m', 10, 10).then((h) => h.settle('m', { inputTokens: 5, outputTokens: 5, estimated: false }));
    expect(await cancelAnalysisRun(db(), harbor.organizationId, runId)).toBe('cancelled');
    await expect(gateFor(runId).hold('m', 10, 10)).rejects.toMatchObject({ kind: 'aborted' });
    expect(await counters(runId)).toMatchObject({ llmRequests: 1, llmTokens: 10 });
  });

  it('a worker that dies between hold and settle leaves the worst case charged (fail closed)', async () => {
    const runId = await runningRun({ maxRequests: 100, maxTokens: 1_000 });
    await gateFor(runId, { maxTokens: 1_000 }).hold('m', 300, 300); // never settled
    expect(await counters(runId)).toMatchObject({ llmRequests: 1, llmTokens: 600 });
    await expect(gateFor(runId, { maxTokens: 1_000 }).hold('m', 300, 300)).rejects.toMatchObject({ kind: 'budget_exceeded' });
  });

  it('usage above the hold is charged in full, and later calls are refused', async () => {
    const runId = await runningRun({ maxRequests: 100, maxTokens: 1_000 });
    const gate = gateFor(runId, { maxTokens: 1_000 });
    await gate.hold('m', 100, 100).then((h) => h.settle('m', { inputTokens: 900, outputTokens: 300, estimated: false }));
    expect((await counters(runId)).llmTokens).toBe(1_200);
    await expect(gate.hold('m', 1, 1)).rejects.toMatchObject({ kind: 'budget_exceeded' });
  });

  it('failed calls: a refusal costs nothing, a processed failure costs its usage, a server error or no answer costs the worst case (N408)', async () => {
    const runId = await runningRun();
    const gate = gateFor(runId);
    await gate.hold('m', 100, 100).then((h) => h.settle('m', null, { kind: 'rate_limited', status: 429 }));
    expect((await counters(runId)).llmTokens).toBe(0);
    await gate.hold('m', 100, 100).then((h) => h.settle('m', { inputTokens: 70, outputTokens: 100, estimated: false }, { kind: 'invalid_output' }));
    expect((await counters(runId)).llmTokens).toBe(170);
    await gate.hold('m', 100, 100).then((h) => h.settle('m', null, { kind: 'timeout' }));
    expect(await counters(runId)).toMatchObject({ llmRequests: 3, llmTokens: 370 });
    await gate.hold('m', 100, 100).then((h) => h.settle('m', null, { kind: 'unavailable', status: 503 }));
    expect(await counters(runId)).toMatchObject({ llmRequests: 4, llmTokens: 570 });
  });

  it('a cost limit without a price for the model refuses every call', async () => {
    const runId = await runningRun();
    await expect(gateFor(runId, { maxCostUsd: 1 }).hold('unpriced', 10, 10)).rejects.toMatchObject({ kind: 'budget_exceeded', details: { issues: ['no price configured for the model'] } });
    expect((await counters(runId)).llmRequests).toBe(0);
  });

  it('with a price, spend is held, corrected and capped across concurrent workers', async () => {
    const runId = await runningRun();
    // 10 USD per million tokens each way: a 100 + 100 token hold is 0.002 USD; the limit allows 5.
    const prices = { m: { inputPerMTok: 10, outputPerMTok: 10 } };
    const gates = Array.from({ length: 4 }, () => gateFor(runId, { maxCostUsd: 0.01, prices }));
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => gates[i % 4]!.hold('m', 100, 100)));
    const holds = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<(typeof gates)[0]['hold']>>> => r.status === 'fulfilled').map((r) => r.value);
    expect(holds).toHaveLength(5);
    expect(Number((await counters(runId)).llmCostMicros)).toBe(10_000);
    await Promise.all(holds.map((h) => h.settle('m', { inputTokens: 50, outputTokens: 50, estimated: false })));
    // Five calls of 100 tokens at 10 USD per million = 0.005 USD.
    expect(Number((await counters(runId)).llmCostMicros)).toBe(5_000);
  });
});

describe('leases', () => {
  it('an expired lease is not renewed and cannot commit, even by the worker that held it', async () => {
    await ingestSynthetic(harbor, 5, 402);
    const runId = await createRun(harbor, { scope: { latest: 5 }, options: { sampleSize: 5 } });
    const task = await db().agentTask.findFirstOrThrow({ where: { runId } });
    const claimed = (await claimTask(db(), { organizationId: harbor.organizationId, taskId: task.id, workerId: 'w1', leaseMs: 5 }))!;
    await new Promise((r) => setTimeout(r, 50));
    expect(await heartbeatTask(db(), claimed, 'w1', 60_000)).toBe(false);
    let wrote = false;
    await expect(
      completeTask(db(), claimed, 'w1', () => {
        wrote = true;
        return Promise.resolve({ output: {} });
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(wrote).toBe(false);
    expect((await db().agentTask.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('running');
  });
});

describe('telemetry and coverage through the worker', () => {
  it('a database fault while storing call metadata does not fail the task, and the loss is reported', async () => {
    await ingestSynthetic(harbor, 6, 403);
    const runId = await createRun(harbor, { scope: { latest: 6 }, options: { sampleSize: 6 } });
    await db().$executeRawUnsafe(`CREATE OR REPLACE FUNCTION llm_calls_fault() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated outage'; END $$ LANGUAGE plpgsql`);
    await db().$executeRawUnsafe(`CREATE TRIGGER llm_calls_fault BEFORE INSERT ON llm_calls FOR EACH ROW EXECUTE FUNCTION llm_calls_fault()`);
    try {
      const w = await startTestWorker(testConfig());
      workers.push(w);
      expect(await waitForRun(runId)).toBe('succeeded');
      expect(await db().llmCall.count({ where: { runId } })).toBe(0);
      const outputs = (await db().agentTask.findMany({ where: { runId } })).map((t) => t.output as { telemetryLost?: number });
      expect(outputs.reduce((n, o) => n + (o.telemetryLost ?? 0), 0)).toBeGreaterThan(0);
      // Budget counters are exact regardless.
      expect((await counters(runId)).llmRequests).toBeGreaterThan(0);
      expect(w.logs.join('')).toContain('provider call metadata could not be stored');
    } finally {
      await db().$executeRawUnsafe('DROP TRIGGER IF EXISTS llm_calls_fault ON llm_calls');
      await db().$executeRawUnsafe('DROP FUNCTION IF EXISTS llm_calls_fault()');
    }
  });

  it('coverage is classified conversations over everything in scope, including failed extractions', async () => {
    const { dataset } = await ingestSynthetic(harbor, 10, 404);
    const runId = await createRun(harbor, { scope: { latest: 10 }, options: { sampleSize: 10 } });
    const total = await db().conversation.count({ where: { organizationId: harbor.organizationId } });
    const doomed = new Set((await db().conversation.findMany({ where: { organizationId: harbor.organizationId }, take: 3, orderBy: { id: 'asc' }, select: { id: true } })).map((c) => c.id));
    const inner = new MockProvider({ handlers: mockHandlers });
    const provider: LlmProvider = {
      name: inner.name,
      model: inner.model,
      generate: (r) => {
        if (r.purpose === 'extraction.extract' && [...doomed].some((id) => r.messages[1]!.content.includes(id))) return Promise.reject(new ProviderError('context_too_large'));
        return inner.generate(r);
      },
    };
    const w = await startTestWorker(testConfig(), { provider });
    workers.push(w);
    expect(await waitForRun(runId)).toBe('failed');
    const summary = (await db().agentRun.findUniqueOrThrow({ where: { id: runId } })).summary as { conversations: number; population: number; failed: number; coverage: number; topics: Array<{ key: string; conversations: number }> };
    expect(summary).toMatchObject({ conversations: total - 3, population: total, failed: 3 });
    const classified = summary.topics.filter((t) => t.key !== 'unclassified').reduce((n, t) => n + t.conversations, 0);
    expect(summary.coverage).toBeCloseTo(classified / total, 10);
    expect(dataset.records.length).toBe(10);
  });
});

describe('evidence integrity in the database', () => {
  async function storedExtraction() {
    await ingestSynthetic(harbor, 6, 405);
    await ingestSynthetic(cedar, 3, 406);
    const runId = await createRun(harbor, { scope: { latest: 6 }, options: { sampleSize: 6 } });
    const w = await startTestWorker(testConfig());
    workers.push(w);
    expect(await waitForRun(runId)).toBe('succeeded');
    return db().extraction.findFirstOrThrow({ where: { runId }, include: { evidence: true } });
  }

  it("evidence citing another conversation's or organization's segment is refused by the database", async () => {
    const e = await storedExtraction();
    const otherConversation = await db().transcriptSegment.findFirstOrThrow({ where: { organizationId: harbor.organizationId, conversationId: { not: e.conversationId } } });
    const otherOrg = await db().transcriptSegment.findFirstOrThrow({ where: { organizationId: cedar.organizationId } });
    const base = { organizationId: harbor.organizationId, extractionId: e.id, conversationId: e.conversationId, field: 'issue', start: 0, end: 4, quote: 'test' };
    await expect(db().evidenceSpan.create({ data: { ...base, segmentId: otherConversation.id } })).rejects.toThrow();
    await expect(db().evidenceSpan.create({ data: { ...base, segmentId: otherOrg.id } })).rejects.toThrow();
  });

  it('every stored topic assignment has its own exact evidence, and only a verified primary topic is accepted', async () => {
    const e = await storedExtraction();
    const runId = e.runId;
    const assignments = await db().topicAssignment.findMany({ where: { extraction: { runId } }, include: { topic: true } });
    expect(assignments.length).toBeGreaterThan(0);
    for (const a of assignments) {
      // "unclassified" is not a claim: it carries no evidence by design.
      if (a.topic.key === 'unclassified') {
        expect(a.reasons).toEqual(['no_quotable_topic']);
        continue;
      }
      const spans = await db().evidenceSpan.findMany({ where: { extractionId: a.extractionId, field: 'topic', topicKey: a.topic.key }, include: { segment: true } });
      expect(spans.length).toBeGreaterThan(0);
      for (const s of spans) expect(s.segment.text.slice(s.start, s.end)).toBe(s.quote);
      if (a.rank > 0) expect(a.review).toBe('needs_review');
    }
    const extractions = await db().extraction.findMany({ where: { runId } });
    for (const x of extractions) expect(x.confidence).toBeLessThanOrEqual(Math.min(x.modelConfidence ?? 1, x.support) + 1e-9);
  });
});
