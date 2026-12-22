import { mockHandlers } from '@cie/agents';
import { cancelAnalysisRun, claimTask, createAnalysisRun, dbBudgetGate, type SeededTenant } from '@cie/db';
import { MockProvider, ProviderError, type LlmProvider, type MockFaultRule } from '@cie/providers';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTaskQueue, redisConnection } from '../../src/queue';
import { clearPrefix, createRun, db, ingestSynthetic, resetData, runStatus, startTestWorker, testConfig, waitFor, waitForRun, type TestWorker } from './helpers';

let tenants: Record<string, SeededTenant>;
let harbor: SeededTenant;
let cedar: SeededTenant;
const workers: TestWorker[] = [];

async function worker(overrides: Record<string, string> = {}, options: Parameters<typeof startTestWorker>[1] = {}): Promise<TestWorker> {
  const w = await startTestWorker(testConfig(overrides), options);
  workers.push(w);
  return w;
}
const mock = (faults: MockFaultRule[] = []) => new MockProvider({ handlers: mockHandlers, faults });

beforeEach(async () => {
  tenants = await resetData();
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

describe('analysis worker (PostgreSQL + Redis, mock provider)', () => {
  it('runs discovery and extraction through the outbox, queue and worker, with exact evidence', async () => {
    const { dataset } = await ingestSynthetic(harbor, 60, 101);
    const runId = await createRun(harbor, { scope: { latest: 60 }, options: { sampleSize: 20, maxTopics: 12 } });
    const w = await worker();
    expect(await waitForRun(runId)).toBe('succeeded');

    const run = await db().agentRun.findUniqueOrThrow({ where: { id: runId } });
    const conversations = await db().conversation.count({ where: { organizationId: harbor.organizationId } });
    const extractions = await db().extraction.count({ where: { runId } });
    expect(extractions).toBe(conversations);
    const taxonomy = await db().taxonomyVersion.findFirstOrThrow({ where: { runId }, include: { topics: true } });
    expect(taxonomy.version).toBe(1);
    expect(taxonomy.topics.map((t) => t.key)).toContain('unclassified');
    expect(taxonomy.topics.length).toBeGreaterThan(3);

    // Every stored quote is exactly the segment text at its offsets (UTF-16 units; Postgres substr counts code points, so compare in JS).
    const spans = await db().evidenceSpan.findMany({ where: { extraction: { runId } }, include: { segment: { select: { text: true, conversationId: true } } } });
    expect(spans.length).toBeGreaterThan(conversations);
    for (const s of spans) {
      expect(s.segment.text.slice(s.start, s.end)).toBe(s.quote);
      expect(s.segment.conversationId).toBe(s.conversationId);
    }

    // Budget counters match the call log; the call log holds metadata only.
    const calls = await db().llmCall.findMany({ where: { runId } });
    expect(calls.length).toBe(run.llmRequests);
    expect(calls.every((c) => c.provider === 'mock' && c.status === 'succeeded')).toBe(true);
    const summary = run.summary as { conversations: number; failed: number; coverage: number; topics: Array<{ key: string }> };
    expect(summary).toMatchObject({ conversations, failed: 0 });
    expect(summary.coverage).toBeGreaterThan(0.8);

    // No planted personal data in stored model output or in the worker's logs.
    const planted = dataset.labels.flatMap((l) => l.planted_pii).filter((p) => p.length >= 6);
    const stored = JSON.stringify(await db().extraction.findMany({ where: { runId }, select: { fields: true } })) + JSON.stringify(spans.map((s) => s.quote));
    for (const p of planted) expect(stored).not.toContain(p);
    for (const p of planted) expect(w.logs.join('')).not.toContain(p);
    expect(w.outcomes.filter((o) => o === 'succeeded')).toHaveLength(1 + Math.ceil(conversations / 10));
  });

  it('a duplicate queue delivery does not run a task twice', async () => {
    await ingestSynthetic(harbor, 12, 102);
    const runId = await createRun(harbor, { scope: { latest: 12 }, options: { sampleSize: 10 } });
    const w = await worker();
    await waitForRun(runId);
    const task = await db().agentTask.findFirstOrThrow({ where: { runId, stage: 'extract' } });
    // Re-deliver a finished task under a new job ID, as a crashed relay would.
    const queue = createTaskQueue(redisConnection(w.config.REDIS_URL), w.config.QUEUE_PREFIX);
    await queue.add('task', { organizationId: harbor.organizationId, taskId: task.id, runId }, { jobId: crypto.randomUUID() });
    await waitFor('the duplicate to be skipped', async () => w.outcomes.includes('skipped'));
    await queue.close();
    const after = await db().agentTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(after.attempt).toBe(1);
    expect(await db().extraction.count({ where: { runId } })).toBe(await db().conversation.count({ where: { organizationId: harbor.organizationId } }));
  });

  it('a worker whose lease was taken over commits nothing; the task is recovered and finished once', async () => {
    await ingestSynthetic(harbor, 12, 103);
    const runId = await createRun(harbor, { scope: { latest: 12 }, options: { sampleSize: 10 } });
    let hijacked = false;
    const w = await worker({}, {
      beforeCommit: async (task) => {
        if (task.stage !== 'extract' || hijacked) return;
        hijacked = true;
        // Another worker takes the lease (and then dies) between the model work and the commit.
        await db().agentTask.update({ where: { id: task.id }, data: { leaseOwner: 'another-worker', leaseExpiresAt: new Date(Date.now() - 1_000) } });
      },
    });
    await waitFor('the fenced commit', async () => w.outcomes.includes('lease_lost'));
    const fenced = await db().agentTask.findFirstOrThrow({ where: { runId, stage: 'extract', leaseOwner: 'another-worker' } });
    const input = fenced.input as { conversationIds: string[] };
    expect(await db().extraction.count({ where: { runId, conversationId: { in: input.conversationIds } } })).toBe(0);
    expect(await w.reconcileOnce()).toMatchObject({ expired: 1 });
    expect(await waitForRun(runId)).toBe('succeeded');
    const task = await db().agentTask.findUniqueOrThrow({ where: { id: fenced.id } });
    expect(task).toMatchObject({ status: 'succeeded', attempt: 2 });
    expect(await db().extraction.count({ where: { runId, conversationId: { in: input.conversationIds } } })).toBe(input.conversationIds.length);
  });

  it('a task claimed by a worker that crashed is requeued by the reconciler when its lease expires', async () => {
    await ingestSynthetic(harbor, 8, 104);
    const runId = await createRun(harbor, { scope: { latest: 8 }, options: { sampleSize: 8 } });
    const discover = await db().agentTask.findFirstOrThrow({ where: { runId } });
    // A worker claims the task and dies at once.
    expect(await claimTask(db(), { organizationId: harbor.organizationId, taskId: discover.id, workerId: 'crashed', leaseMs: 1 })).not.toBeNull();
    const w = await worker();
    await waitFor('the duplicate claim to be skipped', async () => w.outcomes.includes('skipped'));
    expect(await w.reconcileOnce()).toMatchObject({ expired: 1 });
    expect(await waitForRun(runId)).toBe('succeeded');
  });

  it('a retryable provider failure is retried after a delay and the run still succeeds', async () => {
    await ingestSynthetic(harbor, 8, 105);
    const runId = await createRun(harbor, { scope: { latest: 8 }, options: { sampleSize: 8 } });
    await worker({}, { provider: mock([{ purpose: 'extraction.extract', fault: 'unavailable', times: 1 }]) });
    expect(await waitForRun(runId)).toBe('succeeded');
    const task = await db().agentTask.findFirstOrThrow({ where: { runId, stage: 'extract' } });
    expect(task).toMatchObject({ status: 'succeeded', attempt: 2, errorCode: 'unavailable' });
    expect(await db().llmCall.count({ where: { runId, status: 'failed', errorKind: 'unavailable' } })).toBe(1);
  });

  it('a task that keeps failing is dead-lettered and the run fails with its partial results kept', async () => {
    await ingestSynthetic(harbor, 25, 106);
    const runId = await createRun(harbor, { scope: { latest: 25 }, options: { sampleSize: 10 } });
    const inner = mock();
    // Every extraction call for the conversations of the last extraction task fails.
    let doomed: Promise<Set<string>> | null = null;
    const provider: LlmProvider = {
      name: inner.name,
      model: inner.model,
      async generate(r) {
        if (r.purpose === 'extraction.extract') {
          doomed ??= db()
            .agentTask.findMany({ where: { runId, stage: 'extract' }, orderBy: { idempotencyKey: 'desc' }, take: 1 })
            .then(([t]) => new Set((t!.input as { conversationIds: string[] }).conversationIds));
          const ids = await doomed;
          if ([...ids].some((id) => r.messages[1]!.content.includes(id))) throw new ProviderError('unavailable');
        }
        return inner.generate(r);
      },
    };
    await worker({}, { provider });
    expect(await waitForRun(runId, 80_000)).toBe('failed');
    const run = await db().agentRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.errorCode).toBe('tasks_failed');
    const dead = await db().agentTask.findMany({ where: { runId, status: 'dead_lettered' } });
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({ attempt: 3, errorCode: 'unavailable' });
    const failedCount = (await doomed!).size;
    const total = await db().conversation.count({ where: { organizationId: harbor.organizationId } });
    expect(await db().extraction.count({ where: { runId } })).toBe(total - failedCount);
    expect((run.summary as { failed: number }).failed).toBe(failedCount);
  });

  it('stops at the run budget: no request beyond the limit is sent', async () => {
    await ingestSynthetic(harbor, 20, 107);
    const runId = await createRun(harbor, { scope: { latest: 20 }, options: { sampleSize: 10 }, budget: { maxRequests: 7, maxTokens: 2_000_000 } });
    await worker({ EXTRACTION_CONCURRENCY: '1', WORKER_CONCURRENCY: '1' });
    expect(await waitForRun(runId)).toBe('failed');
    const run = await db().agentRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.llmRequests).toBe(7);
    expect(await db().llmCall.count({ where: { runId } })).toBe(7);
    expect(await db().agentTask.count({ where: { runId, status: 'failed_permanent', errorCode: 'budget_exceeded' } })).toBeGreaterThan(0);
  });

  it('cancelling a run discards the results of a task that is running and cancels pending tasks', async () => {
    await ingestSynthetic(harbor, 25, 108);
    const runId = await createRun(harbor, { scope: { latest: 25 }, options: { sampleSize: 10 } });
    const w = await worker({ WORKER_CONCURRENCY: '1' }, {
      beforeCommit: async (task) => {
        if (task.stage === 'extract') expect(await cancelAnalysisRun(db(), harbor.organizationId, runId)).not.toBe('not_found');
      },
    });
    expect(await waitForRun(runId)).toBe('cancelled');
    await waitFor('the running task to stop', async () => w.outcomes.includes('cancelled'));
    expect(await db().extraction.count({ where: { runId } })).toBe(0);
    const open = await db().agentTask.count({ where: { runId, status: { in: ['pending', 'leased', 'running'] } } });
    expect(open).toBe(0);
  });

  it('refuses to run a task on a different provider than its run was created for', async () => {
    await ingestSynthetic(harbor, 5, 109);
    const runId = await createRun(harbor, { scope: { latest: 5 }, options: { sampleSize: 5 } }, { provider: 'openai', model: 'configured-model' });
    await worker();
    expect(await waitForRun(runId)).toBe('failed');
    expect(await db().agentTask.findFirstOrThrow({ where: { runId } })).toMatchObject({ status: 'failed_permanent', errorCode: 'provider_mismatch' });
    expect(await db().llmCall.count({ where: { runId } })).toBe(0);
  });

  it("a tampered task cannot read or write another tenant's conversations", async () => {
    await ingestSynthetic(harbor, 6, 110);
    await ingestSynthetic(cedar, 6, 111);
    const taxonomyRun = await createRun(harbor, { scope: { latest: 6 }, options: { sampleSize: 6 } });
    const first = await worker();
    await waitForRun(taxonomyRun);
    await first.stop();
    const taxonomy = await db().taxonomyVersion.findFirstOrThrow({ where: { runId: taxonomyRun } });
    const runId = await createRun(harbor, { scope: { latest: 6 }, taxonomyVersionId: taxonomy.id });
    const foreign = await db().conversation.findMany({ where: { organizationId: cedar.organizationId }, select: { id: true } });
    expect(foreign).toHaveLength(6);
    const task = await db().agentTask.findFirstOrThrow({ where: { runId } });
    const input = task.input as { conversationIds: string[]; taxonomyVersionId: string };
    await db().agentTask.update({ where: { id: task.id }, data: { input: { ...input, conversationIds: [...input.conversationIds, ...foreign.map((f) => f.id)] } } });
    await worker();
    expect(await waitForRun(runId)).toBe('succeeded');
    expect(await db().extraction.count({ where: { runId, organizationId: cedar.organizationId } })).toBe(0);
    expect(await db().extraction.count({ where: { conversationId: { in: foreign.map((f) => f.id) } } })).toBe(0);
    expect(await db().extraction.count({ where: { runId } })).toBe(6);
    const output = (await db().agentTask.findUniqueOrThrow({ where: { id: task.id } })).output as { failed: Array<{ kind: string }> };
    expect(output.failed).toHaveLength(6);
    expect(output.failed.every((f) => f.kind === 'not_found')).toBe(true);
  });

  it('re-announces pending tasks whose queue messages were lost (Redis data loss)', async () => {
    await ingestSynthetic(harbor, 6, 112);
    const config = testConfig({ ORPHAN_AFTER_MS: '1000' });
    const runId = await createRun(harbor, { scope: { latest: 6 }, options: { sampleSize: 6 } });
    // The relay publishes, then the queue loses everything before a worker consumes it.
    const queue = createTaskQueue(redisConnection(config.REDIS_URL), config.QUEUE_PREFIX);
    const { relayOutbox } = await import('@cie/db');
    const { publishEvent } = await import('../../src/queue');
    expect((await relayOutbox(db(), (e) => publishEvent(queue, e))).published).toBe(1);
    await queue.close();
    expect(await clearPrefix(config.QUEUE_PREFIX)).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 1_200));
    const w = await startTestWorker(config);
    workers.push(w);
    expect(await w.reconcileOnce()).toMatchObject({ reannounced: 1 });
    expect(await waitForRun(runId)).toBe('succeeded');
  });

  it('the outbox keeps events when the queue is unreachable and publishes them once it is back', async () => {
    await ingestSynthetic(harbor, 4, 113);
    await createRun(harbor, { scope: { latest: 4 }, options: { sampleSize: 5 } });
    const { relayOutbox } = await import('@cie/db');
    const down = await relayOutbox(db(), async () => {
      throw new Error('connect ECONNREFUSED');
    });
    expect(down).toEqual({ published: 0, failed: 1 });
    const event = await db().outboxEvent.findFirstOrThrow();
    expect(event).toMatchObject({ publishedAt: null, attempts: 1, lastError: 'publish failed (Error)' });
    const w = await worker();
    await waitFor('the event to be published', async () => (await db().outboxEvent.findFirstOrThrow({ where: { id: event.id } })).publishedAt);
    await waitFor('the run to finish', async () => ['succeeded', 'failed'].includes(await runStatus((await db().agentRun.findFirstOrThrow()).id)));
    expect(w.outcomes).toContain('succeeded');
  });

  it('stop() lets a running task finish before the worker exits', async () => {
    await ingestSynthetic(harbor, 6, 114);
    const runId = await createRun(harbor, { scope: { latest: 6 }, options: { sampleSize: 6 } });
    let entered!: () => void;
    const inCommit = new Promise<void>((r) => (entered = r));
    const w = await startTestWorker(testConfig({ SHUTDOWN_GRACE_MS: '10000' }), {
      beforeCommit: async () => {
        entered();
        await new Promise((r) => setTimeout(r, 1_500));
      },
    });
    await inCommit;
    const started = Date.now();
    await w.stop();
    expect(Date.now() - started).toBeGreaterThan(1_000);
    expect(w.outcomes[0]).toBe('succeeded');
    const discover = await db().agentTask.findFirstOrThrow({ where: { runId, stage: 'discover' } });
    expect(discover.status).toBe('succeeded');
    await clearPrefix(w.config.QUEUE_PREFIX);
  });
});

describe('M2 adversarial: concurrency on the shared database', () => {
  it('ten workers claiming the same task at once: exactly one wins', async () => {
    await ingestSynthetic(harbor, 5, 120);
    const runId = await createRun(harbor, { scope: { latest: 5 }, options: { sampleSize: 5 } });
    const task = await db().agentTask.findFirstOrThrow({ where: { runId } });
    const claims = await Promise.all(Array.from({ length: 10 }, (_, i) => claimTask(db(), { organizationId: harbor.organizationId, taskId: task.id, workerId: `w${i}`, leaseMs: 30_000 })));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await db().agentTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: 'running', attempt: 1 });
  });

  it('a claim with the wrong organization does nothing', async () => {
    await ingestSynthetic(harbor, 5, 121);
    const runId = await createRun(harbor, { scope: { latest: 5 }, options: { sampleSize: 5 } });
    const task = await db().agentTask.findFirstOrThrow({ where: { runId } });
    expect(await claimTask(db(), { organizationId: cedar.organizationId, taskId: task.id, workerId: 'intruder', leaseMs: 30_000 })).toBeNull();
    expect((await db().agentTask.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('pending');
  });

  it('the shared budget holds under concurrent requests from many workers', async () => {
    await ingestSynthetic(harbor, 5, 122);
    const runId = await createRun(harbor, { scope: { latest: 5 }, options: { sampleSize: 5 }, budget: { maxRequests: 5, maxTokens: 1_000_000 } });
    // Holds are taken by running tasks, so the run is running (a stopped run reserves nothing; see reliability tests).
    await db().agentRun.update({ where: { id: runId }, data: { status: 'running' } });
    const gates = Array.from({ length: 4 }, () => dbBudgetGate(db(), { organizationId: harbor.organizationId, runId, maxRequests: 5, maxTokens: 1_000_000 }));
    const results = await Promise.allSettled(Array.from({ length: 24 }, (_, i) => gates[i % 4]!.hold('m', 100, 100)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect(results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').every((r) => (r.reason as ProviderError).kind === 'budget_exceeded')).toBe(true);
    const holds = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<(typeof gates)[0]['hold']>>> => r.status === 'fulfilled').map((r) => r.value);
    await Promise.all(holds.map((h) => h.settle('m', { inputTokens: 10, outputTokens: 5, estimated: false })));
    expect(await db().agentRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({ llmRequests: 5, llmTokens: 75 });
  });

  it('two runs racing with one Idempotency-Key produce one run', async () => {
    await ingestSynthetic(harbor, 5, 123);
    const body = { scope: { latest: 5 }, options: { sampleSize: 5, maxTopics: 12, criticRounds: 1, seed: 1 }, budget: { maxRequests: 100, maxTokens: 100_000 } } as const;
    const userId = Object.values(harbor.users)[0]!.userId;
    const results = await Promise.all(Array.from({ length: 8 }, () => createAnalysisRun(db(), { organizationId: harbor.organizationId, userId, idempotencyKey: 'race-key-0001', body, provider: 'mock', model: 'mock-rules-v1' })));
    expect(new Set(results.map((r) => r.runId)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await db().agentTask.count({ where: { runId: results[0]!.runId } })).toBe(1);
    expect(await db().outboxEvent.count()).toBe(1);
  });
});
