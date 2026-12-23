/**
 * Release-hardening cases on real PostgreSQL. P402-P404: what is left of a deleted conversation. P406: concurrent
 * organization deletion. P410: storage failures during uploads. P411: late settlement. P412: ranking many groups.
 * N405, N407 and N408 through the database budgets.
 */
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerQuestion, mockHandlers } from '@cie/agents';
import { CreateAnalysisRunBody } from '@cie/contracts';
import { claimThread, createAnalysisRun, createChatToolBackend, createThread, dbBudgetGate, deleteConversation, deleteConversations, deleteOrganization, expireReservations, generateInsights, organizationGate, REMOVED_ANSWER, saveExchange, setSpendingLimits, spendingSummary, submitFeedback, type PrismaClient, type SeededTenant } from '@cie/db';
import { errorFromStatus, MockProvider, ProviderError, withBudget, type LlmProvider, type PriceTable } from '@cie/providers';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, db, HARBOR, login, multipartBody, resetData } from './helpers';
import { Scenario, times } from './scenario';

let app: FastifyInstance;
let harbor: SeededTenant;
let org: string;
const user = (role: string) => Object.values(harbor.users).find((u) => u.role === role)!.userId;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const everything = async () => {
  const c = db();
  const rows = await Promise.all([c.chatMessage.findMany(), c.insight.findMany(), c.feedback.findMany(), c.actionProposal.findMany(), c.topic.findMany(), c.evidenceSpan.findMany(), c.auditEvent.findMany(), c.agentTask.findMany(), c.outboxEvent.findMany()]);
  return JSON.stringify(rows, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v));
};

beforeAll(async () => {
  app = (await createTestApp()).app;
});
beforeEach(async () => {
  harbor = (await resetData()).harborview!;
  org = harbor.organizationId;
});
afterAll(async () => {
  await app.close();
});

const SECRET = 'my daughter Ana is in hospital';

/** Runs `during` once, right before the first write of the given model, and gives it a moment to finish. */
function interleave(model: 'chatMessage' | 'insight', during: () => Promise<unknown>): { client: PrismaClient; done: () => Promise<unknown> } {
  let started: Promise<unknown> | null = null;
  const hook = async <A>({ args, query }: { args: A; query: (a: A) => Promise<unknown> }) => {
    started ??= during().catch((e: unknown) => e);
    await Promise.race([started, sleep(400)]);
    return query(args);
  };
  const client = (model === 'insight' ? db().$extends({ query: { insight: { create: hook } } }) : db().$extends({ query: { chatMessage: { create: hook } } })) as unknown as PrismaClient;
  return { client, done: () => started ?? Promise.resolve() };
}

describe('P402 a conversation deleted while an answer that quotes it is being written', () => {
  async function exchange(client: PrismaClient, before: () => Promise<unknown> = () => Promise.resolve()) {
    const thread = await createThread(db(), org, user('analyst'), 'T');
    const claim = (await claimThread(db(), org, user('analyst'), thread.id))!;
    const backend = createChatToolBackend(db(), org, { minSupport: 1 });
    const found = await backend.run('find_evidence', { topic: 'late_fee', limit: 5 });
    const evidence = found.evidence.map((e, i) => ({ ...e, id: `e${i + 1}` }));
    expect(JSON.stringify(evidence)).toContain(SECRET);
    await before();
    return saveExchange(client, { organizationId: org, threadId: thread.id, claim, question: 'q', answer: `Example: ${evidence.map((e) => e.quote).join(' ')} [e1]`, status: 'answered', toolResults: [{ id: 'r1', tool: 'find_evidence', args: {}, ...found, evidence }], statements: [{ type: 'quote', text: evidence[0]!.quote }], citations: ['e1'], flags: [], provider: 'mock', model: 'm', promptVersion: 'v', modelCalls: 1 });
  }
  let id: string;
  beforeEach(async () => {
    const s = await Scenario.create(db(), harbor, ['late_fee']);
    [id] = (await s.add([{ startedAt: '2026-10-01T00:00:00Z', topic: 'late_fee', quote: SECRET }])) as [string];
  });
  it('deleted before it is saved: the answer is refused and nothing is stored', async () => {
    await expect(exchange(db(), () => deleteConversation(db(), org, user('admin'), id))).rejects.toMatchObject({ code: 'conflict' });
    expect(await everything()).not.toContain(SECRET);
  });
  it('deleted in the middle of saving: no copy survives, whichever comes first', async () => {
    const { client, done } = interleave('chatMessage', () => deleteConversation(db(), org, user('admin'), id));
    await exchange(client).catch(() => undefined);
    await done();
    expect(await db().conversation.count()).toBe(0);
    expect(await everything()).not.toContain(SECRET);
  });
});

describe('P403 a conversation deleted while an insight that quotes it is being written', () => {
  it('leaves no copy of the quote', async () => {
    const s = await Scenario.create(db(), harbor, ['late_fee', 'device_setup']);
    const ids = await s.add([
      ...times(60, { startedAt: '2026-10-01T00:00:00Z', topic: 'device_setup' }),
      ...times(60, { startedAt: '2026-10-08T00:00:00Z', topic: 'late_fee', quote: SECRET }),
    ]);
    const quoted = ids.slice(60);
    const query = { from: '2026-10-08T00:00:00.000Z', to: '2026-10-15T00:00:00.000Z', minSupport: 10, taxonomyVersionId: s.taxonomyVersionId } as never;
    const all = () => db().$transaction((tx) => deleteConversations(tx, org, quoted), { timeout: 20_000 });
    const { client, done } = interleave('insight', all);
    const made = await generateInsights(client, org, user('analyst'), query).catch((e: unknown) => e);
    await done();
    expect(made).toBeInstanceOf(Array);
    expect(await db().conversation.count()).toBe(60);
    expect(await everything()).not.toContain(SECRET);
  });
});

describe('P404 what people wrote about a deleted conversation', () => {
  it('corrections and notes on its analysis go with it; notes on an answer that quoted it are cleared', async () => {
    const s = await Scenario.create(db(), harbor, ['late_fee']);
    const [gone, kept] = (await s.add([
      { startedAt: '2026-10-01T00:00:00Z', topic: 'late_fee', sentiment: 'negative', quote: SECRET },
      { startedAt: '2026-10-02T00:00:00Z', topic: 'late_fee', sentiment: 'negative', quote: 'another call' },
    ])) as [string, string];
    const extraction = async (conversationId: string) => (await db().extraction.findFirstOrThrow({ where: { conversationId }, orderBy: { createdAt: 'desc' } })).id;
    const assignment = async (conversationId: string) => (await db().topicAssignment.findFirstOrThrow({ where: { conversationId } })).id;
    const note = (about: string) => ({ correctedValue: `${about} corrected`, note: `${about} note` });
    const u = user('analyst');
    await submitFeedback(db(), org, u, { targetType: 'extraction_field', targetId: await extraction(gone), field: 'sentiment', verdict: 'incorrect', ...note('Ana') });
    await submitFeedback(db(), org, u, { targetType: 'topic_assignment', targetId: await assignment(gone), verdict: 'incorrect', ...note('Ana') });
    await submitFeedback(db(), org, u, { targetType: 'extraction_field', targetId: await extraction(kept), field: 'sentiment', verdict: 'incorrect', ...note('other') });
    const thread = await createThread(db(), org, u, 'T');
    const claim = (await claimThread(db(), org, u, thread.id))!;
    const evidence = [{ id: 'e1', conversationId: gone, externalId: 'x', segmentId: (await db().transcriptSegment.findFirstOrThrow({ where: { conversationId: gone } })).id, segmentIndex: 0, quote: SECRET }];
    const message = await saveExchange(db(), { organizationId: org, threadId: thread.id, claim, question: 'q', answer: SECRET, status: 'answered', toolResults: [{ id: 'r1', evidence }], statements: [], citations: [], flags: [], provider: 'mock', model: 'm', promptVersion: 'v', modelCalls: 1 });
    await submitFeedback(db(), org, u, { targetType: 'chat_message', targetId: message.id, verdict: 'unsupported', note: 'the part about Ana is wrong' });

    await deleteConversation(db(), org, user('admin'), gone);
    const left = await db().feedback.findMany({ orderBy: { createdAt: 'asc' } });
    expect(left.map((f) => [f.targetType, f.verdict, f.correctedValue, f.note])).toEqual([
      ['extraction_field', 'incorrect', 'other corrected', 'other note'],
      ['chat_message', 'unsupported', null, null],
    ]);
    expect((await db().chatMessage.findUniqueOrThrow({ where: { id: message.id } })).content).toBe(REMOVED_ANSWER);
    expect(await everything()).not.toMatch(/Ana/);
  });
});

describe('many deletions at once', () => {
  it('that clear the same insights and answers all succeed', async () => {
    const s = await Scenario.create(db(), harbor, ['late_fee']);
    const ids = await s.add(times(24, { startedAt: '2026-10-01T00:00:00Z', topic: 'late_fee', quote: SECRET }));
    const evidence = ids.map((conversationId) => ({ conversationId, externalId: 'x', segmentId: conversationId, quote: SECRET }));
    const insight = (i: number) => ({ organizationId: org, taxonomyVersionId: s.taxonomyVersionId, kind: 'topic_rising', title: 't', description: 'd', status: 'confirmed', basis: {}, evidence: i % 2 ? evidence : [...evidence].reverse(), dedupeKey: `k${i}` });
    await db().insight.createMany({ data: Array.from({ length: 30 }, (_, i) => insight(i)) });
    const results = await Promise.allSettled(ids.map((id) => deleteConversation(db(), org, user('admin'), id)));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(await db().conversation.count()).toBe(0);
    expect(await everything()).not.toContain(SECRET);
  });
});

describe('P406 deleting an organization', () => {
  /** Rows of one organization in every table that has an organization. */
  async function rowsOf(organizationId: string): Promise<Record<string, number>> {
    const tables = await db().$queryRaw<Array<{ t: string }>>`SELECT table_name AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'organization_id'`;
    const out: Record<string, number> = {};
    for (const { t } of tables) {
      const [r] = await db().$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "${t}" WHERE organization_id = $1::uuid`, organizationId);
      if (r!.n > 0n) out[t] = Number(r!.n);
    }
    return out;
  }
  it('requested by several people at once: done once, and the others are told it is gone', async () => {
    await (await Scenario.create(db(), harbor, ['late_fee'])).add(times(50, { startedAt: '2026-10-01T00:00:00Z', topic: 'late_fee' }));
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => deleteOrganization(db(), org, 'harborview')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'not_found' });
    expect(await rowsOf(org)).toEqual({});
  });
  it('while workers and people keep writing: succeeds at once, and nothing is left or comes back', async () => {
    const s = await Scenario.create(db(), harbor, ['late_fee']);
    await s.add(times(200, { startedAt: '2026-10-01T00:00:00Z', topic: 'late_fee' }));
    const other = await rowsOf((await db().organization.findUniqueOrThrow({ where: { slug: 'cedar-ridge' } })).id);
    let stop = false;
    let written = 0;
    const writer = async () => {
      while (!stop) {
        await s.add(times(5, { startedAt: '2026-10-02T00:00:00Z', topic: 'late_fee', quote: SECRET })).then(() => written++, () => undefined);
        await createThread(db(), org, user('analyst'), 'T').catch(() => undefined);
      }
    };
    const writers = Array.from({ length: 4 }, writer);
    await sleep(300);
    const outcome = await deleteOrganization(db(), org, 'harborview').then(() => 'deleted', (e: unknown) => e);
    await sleep(200);
    stop = true;
    await Promise.all(writers);
    expect(written).toBeGreaterThan(0);
    expect(outcome).toBe('deleted');
    expect(await rowsOf(org)).toEqual({});
    expect(await everything()).not.toContain(SECRET);
    expect(await rowsOf((await db().organization.findUniqueOrThrow({ where: { slug: 'cedar-ridge' } })).id)).toEqual(other);
  });
});

describe('P410 storage that fails during an upload', () => {
  it('a storage folder that cannot be written: 503 without the path, and no job', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cie-store-'));
    // A file where the folder should be: every write below it fails, on every platform.
    const blocked = join(dir, 'not-a-folder');
    writeFileSync(blocked, '');
    const broken = await createTestApp({ INGEST_STORAGE_DIR: join(blocked, 'uploads') });
    try {
      const token = await login(broken.app, HARBOR.analyst);
      for (const [url, name] of [['/v1/ingestion/jobs', 'a.jsonl'], ['/v1/audio/jobs', 'a.wav']] as const) {
        const body = multipartBody(name, 'x'.repeat(5_000));
        const res = await broken.app.inject({ method: 'POST', url, payload: body.payload, headers: { ...body.headers, authorization: `Bearer ${token}` } });
        expect([url, res.statusCode]).toEqual([url, 503]);
        expect(res.json()).toMatchObject({ error: { code: 'service_unavailable' } });
        expect(res.body).not.toContain('not-a-folder');
      }
      expect(await db().ingestionJob.count()).toBe(0);
      expect(await db().audioJob.count()).toBe(0);
      expect(broken.logs.join('')).not.toContain('not-a-folder');
      expect(readdirSync(dir)).toEqual(['not-a-folder']);
    } finally {
      await broken.app.close();
    }
  });
});

const prices: PriceTable = { m: { inputPerMTok: 1_000, outputPerMTok: 1_000 } };
const orgGate = (o: Partial<Parameters<typeof organizationGate>[1]> = {}) => organizationGate(db(), { organizationId: org, provider: 'openai', prices, ...o });
const usage = () => spendingSummary(db(), org);

describe('P411 a call that finishes after its reservation expired', () => {
  beforeEach(() => setSpendingLimits(db(), org, user('admin'), { dailyCostUsd: 100, monthlyCostUsd: 100 }));
  const expired = async () => {
    const hold = await orgGate({ ttlMs: -1 }).hold('m', 500, 500);
    expect(await expireReservations(db())).toBe(1);
    expect(await usage()).toMatchObject({ day: { requests: 1, tokens: 1_000, costUsd: 1 }, held: { calls: 0 } });
    return hold;
  };
  it('is charged what it really used, more or less than was assumed, in the day and the month', async () => {
    await (await expired()).settle('m', { inputTokens: 3_000, outputTokens: 1_000, estimated: false });
    expect(await usage()).toMatchObject({ day: { requests: 1, tokens: 4_000, costUsd: 4 }, month: { requests: 1, tokens: 4_000, costUsd: 4 } });
    await db().organizationUsage.deleteMany();
    await (await expired()).settle('m', { inputTokens: 100, outputTokens: 100, estimated: false });
    expect(await usage()).toMatchObject({ day: { requests: 1, tokens: 200, costUsd: 0.2 }, month: { costUsd: 0.2 } });
  });
  it('is charged once, even if it settles twice or races with the expiry', async () => {
    const hold = await expired();
    const used = { inputTokens: 1_000, outputTokens: 1_000, estimated: false };
    await Promise.all([hold.settle('m', used), hold.settle('m', used), expireReservations(db())]);
    expect(await usage()).toMatchObject({ day: { requests: 1, tokens: 2_000, costUsd: 2 } });
    for (let i = 0; i < 10; i++) {
      await db().organizationUsage.deleteMany();
      const h = await orgGate({ ttlMs: -1 }).hold('m', 500, 500);
      await Promise.all([expireReservations(db()), h.settle('m', used), expireReservations(db())]);
      expect(await usage()).toMatchObject({ day: { requests: 1, tokens: 2_000, costUsd: 2 }, month: { requests: 1, costUsd: 2 }, held: { calls: 0 } });
    }
  });
  it('a request that was never sent is given back even after the expiry', async () => {
    await (await expired()).release();
    expect(await usage()).toMatchObject({ day: { requests: 0, tokens: 0, costUsd: 0 }, month: { requests: 0, costUsd: 0 } });
  });
});

describe('N405, N407, N408 through the database budgets', () => {
  const request = { purpose: 'test', messages: [{ role: 'user' as const, content: 'hi' }], schema: z.object({}), schemaName: 's', maxOutputTokens: 500, timeoutMs: 1_000 };
  const provider = (answer: () => Promise<never> | Promise<unknown>): LlmProvider => ({ name: 'openai', model: 'm', generate: answer as LlmProvider['generate'] });
  const ok = (inputTokens: number, outputTokens: number) => provider(() => Promise.resolve({ output: {}, usage: { inputTokens, outputTokens, estimated: false }, provider: 'openai', model: 'm', latencyMs: 1, requestId: null, attempts: 1 }));
  it('a call that costs more than it reserved is charged in full and closes the limit', async () => {
    await setSpendingLimits(db(), org, user('admin'), { dailyCostUsd: 2, monthlyCostUsd: 50 });
    await withBudget(ok(1_000, 4_000), orgGate()).generate(request);
    expect(await usage()).toMatchObject({ day: { costUsd: 5, tokens: 5_000 } });
    await expect(withBudget(ok(1, 1), orgGate()).generate({ ...request, maxOutputTokens: 1 })).rejects.toMatchObject({ kind: 'budget_exceeded' });
  });
  it('a server error without usage is charged at its worst case, a rate limit is free', async () => {
    await setSpendingLimits(db(), org, user('admin'), { dailyCostUsd: 20, monthlyCostUsd: 50 });
    await expect(withBudget(provider(() => Promise.reject(errorFromStatus(429, null, 'openai'))), orgGate()).generate(request)).rejects.toBeInstanceOf(ProviderError);
    expect(await usage()).toMatchObject({ day: { requests: 1, costUsd: 0 } });
    await expect(withBudget(provider(() => Promise.reject(errorFromStatus(500, null, 'openai'))), orgGate()).generate(request)).rejects.toBeInstanceOf(ProviderError);
    const { day, held } = await usage();
    expect(day.costUsd).toBeGreaterThanOrEqual(0.5);
    expect(held.calls).toBe(0);
  });
  it('absurd usage is charged without breaking the books, in the organization\'s budget and the run\'s', async () => {
    await setSpendingLimits(db(), org, user('admin'), { dailyCostUsd: 20, monthlyCostUsd: 50 });
    const absurd = ok(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    await withBudget(absurd, orgGate()).generate(request);
    const { day, held } = await usage();
    expect(held.calls).toBe(0);
    expect(day.costUsd).toBeGreaterThan(20);
    const s = await Scenario.create(db(), harbor, ['late_fee']);
    const conversationIds = await s.add(times(1, { startedAt: '2026-10-01T00:00:00Z', topic: 'late_fee' }));
    const { runId } = await createAnalysisRun(db(), { organizationId: org, userId: user('analyst'), idempotencyKey: 'release-1', body: CreateAnalysisRunBody.parse({ scope: { conversationIds } }), provider: 'mock', model: 'mock-rules-v1' });
    await db().agentRun.update({ where: { id: runId }, data: { status: 'running' } });
    const gate = dbBudgetGate(db(), { organizationId: org, runId, maxRequests: 10, maxTokens: 10_000, prices });
    await withBudget(absurd, gate).generate(request);
    await expect(withBudget(absurd, gate).generate(request)).rejects.toMatchObject({ kind: 'budget_exceeded' });
  });
  it('a price that multiplies to infinity is refused before anything is reserved', async () => {
    await setSpendingLimits(db(), org, user('admin'), { dailyCostUsd: 20, monthlyCostUsd: 50 });
    const huge: PriceTable = { m: { inputPerMTok: Number.MAX_VALUE, outputPerMTok: Number.MAX_VALUE } };
    await expect(orgGate({ prices: huge }).hold('m', 1_000, 1_000)).rejects.toMatchObject({ kind: 'budget_exceeded' });
    expect(await usage()).toMatchObject({ day: { requests: 0 }, held: { calls: 0 } });
  });
});

describe('P412 "which product is the worst" with more products than a result lists', () => {
  it('finds the real extremes among all 25, and says how many were compared', async () => {
    const s = await Scenario.create(db(), harbor, ['late_fee']);
    const specs = Array.from({ length: 25 }, (_, p) => {
      // The fewer the conversations, the later a product was listed: the extremes are small groups.
      const n = 60 - p;
      const unresolved = p === 23 ? Math.round(n * 0.9) : p === 24 ? 1 : Math.round(n * 0.5);
      const base = { startedAt: '2026-10-01T00:00:00Z', topic: 'late_fee', product: `Product ${String(p).padStart(2, '0')}` };
      return [...times(unresolved, { ...base, resolution: 'unresolved' }), ...times(n - unresolved, { ...base, resolution: 'resolved' })];
    }).flat();
    await s.add(specs);
    const ctx = { provider: new MockProvider({ handlers: mockHandlers }), timeoutMs: 5_000 };
    const ask = async (question: string) => (await answerQuestion({ question, history: [] }, createChatToolBackend(db(), org), ctx)).answer;
    const highest = await ask('Which product has the highest unresolved rate?');
    expect(highest).toMatch(/Highest unresolved rate among 25 groups with enough data: Product 23,/);
    const lowest = await ask('Which product has the lowest unresolved rate?');
    expect(lowest).toMatch(/Lowest unresolved rate among 25 groups with enough data: Product 24,/);
  });
  it('topics: the largest are listed, so the smallest is not claimed when some are missing', async () => {
    const keys = Array.from({ length: 16 }, (_, i) => `topic_${String(i).padStart(2, '0')}`);
    const s = await Scenario.create(db(), harbor, keys);
    await s.add(keys.flatMap((topic, i) => times(40 - i, { startedAt: '2026-10-01T00:00:00Z', topic })));
    const ctx = { provider: new MockProvider({ handlers: mockHandlers }), timeoutMs: 5_000 };
    const outcome = await answerQuestion({ question: 'What is the least common topic?', history: [] }, createChatToolBackend(db(), org), ctx);
    expect(outcome.answer).not.toMatch(/Lowest/);
    expect((await answerQuestion({ question: 'What are the top topics?', history: [] }, createChatToolBackend(db(), org), ctx)).answer).toMatch(/Highest share of analysed conversations among 16 groups/);
  });
});
