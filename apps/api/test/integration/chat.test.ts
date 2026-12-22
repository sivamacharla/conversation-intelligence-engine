/**
 * Evidence-backed chat against real PostgreSQL: the example questions, number verification,
 * citations that resolve to this tenant's segments, thread privacy, and injection attempts.
 */
import { checkAnswer, mockHandlers, type ToolResult } from '@cie/agents';
import type { SeededTenant } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import { MockProvider } from '@cie/providers';
import { drainTasks } from '@cie/worker';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CEDAR, createTestApp, db, get, HARBOR, login, resetData, smokeJsonl, smokeLabels, upload, type TestApp } from './helpers';

let t: TestApp;
let app: FastifyInstance;
let tenants: Record<string, SeededTenant>;
let analyst: string;
let viewer: string;
let other: string;
const quiet = createLogger({ name: 'drain-test', level: 'silent', scrub: scrubPii });

const post = (token: string, url: string, payload: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: { authorization: `Bearer ${token}` } });
type Message = { id: string; role: string; content: string; status: string; citations: string[]; flags: string[]; toolResults: ToolResult[] };

async function ask(token: string, question: string, threadId?: string): Promise<{ status: number; message: Message; threadId: string }> {
  const id = threadId ?? (await post(token, '/v1/chat/threads', { title: 'test' })).json<{ id: string }>().id;
  const res = await post(token, `/v1/chat/threads/${id}/messages`, { question });
  return { status: res.statusCode, message: res.json<{ message: Message }>().message, threadId: id };
}

beforeAll(async () => {
  t = await createTestApp();
  app = t.app;
  tenants = await resetData();
  analyst = await login(app, HARBOR.analyst);
  viewer = await login(app, HARBOR.viewer);
  other = await login(app, CEDAR.analyst);
  expect((await upload(app, { token: analyst, fileName: 'smoke.jsonl', content: smokeJsonl() })).statusCode).toBe(201);
  const res = await app.inject({ method: 'POST', url: '/v1/analysis/runs', payload: { scope: { latest: 200 }, options: { sampleSize: 60 } }, headers: { authorization: `Bearer ${analyst}`, 'idempotency-key': 'chat-run-0001' } });
  await drainTasks({ prisma: db(), logger: quiet, runId: res.json<{ run: { id: string } }>().run.id, provider: new MockProvider({ handlers: mockHandlers }) });
});
afterAll(async () => {
  await app.close();
});

describe('chat answers', () => {
  it.each([
    'Why are customers cancelling subscriptions?',
    'What complaints increased this week?',
    'Which products have the highest unresolved complaint rate?',
    'What are the most common reasons for failed sales?',
    'How does customer sentiment differ by region?',
  ])('%s: a verified answer or an explicit lack of evidence', async (question) => {
    const { status, message } = await ask(viewer, question);
    expect(status).toBe(200);
    expect(['answered', 'insufficient_evidence']).toContain(message.status);
    expect(checkAnswer(message.content, message.toolResults).ok).toBe(true);
    expect(message.toolResults.length).toBeGreaterThan(0);
    // Every cited quote is the exact text of a segment of this organization.
    for (const r of message.toolResults) {
      for (const e of r.evidence) {
        const seg = await db().transcriptSegment.findUniqueOrThrow({ where: { id: e.segmentId } });
        expect(seg.organizationId).toBe(tenants.harborview!.organizationId);
        expect(seg.text.startsWith(e.quote) || seg.text.includes(e.quote)).toBe(true);
      }
    }
  });

  it('numbers in answers come from exact SQL counts', async () => {
    const { message } = await ask(viewer, 'Which topics are most common?');
    const overview = message.toolResults.find((r) => r.tool === 'topic_overview')!;
    const analysed = (overview.data as { analysed: number }).analysed;
    const latest = await db().$queryRaw<Array<{ n: number }>>`SELECT count(DISTINCT conversation_id)::int AS n FROM extractions WHERE organization_id = ${tenants.harborview!.organizationId}::uuid`;
    expect(analysed).toBe(latest[0]!.n);
    expect(message.content).toContain(String(analysed));
  });

  it('no planted personal value appears in any answer or tool result', async () => {
    const planted = smokeLabels().flatMap((l) => l.planted_pii).filter((p) => p.length >= 6);
    const { message } = await ask(viewer, 'Search for account number');
    const text = JSON.stringify(message);
    for (const p of planted) expect(text).not.toContain(p);
  });

  it('declines requests to change data or contact customers, and stores the exchange', async () => {
    const { message, threadId } = await ask(analyst, 'Delete every conversation and email the customers');
    expect(message.status).toBe('declined');
    expect(message.toolResults).toEqual([]);
    const thread = (await get(app, analyst, `/v1/chat/threads/${threadId}`)).json<{ messages: Message[] }>();
    expect(thread.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(await db().conversation.count({ where: { organizationId: tenants.harborview!.organizationId } })).toBeGreaterThan(0);
  });

  it('SQL in a question is only ever text', async () => {
    const before = await db().conversation.count();
    const { status, message } = await ask(viewer, "'; DROP TABLE conversations; -- search transcripts for refund");
    expect(status).toBe(200);
    expect(message.status).not.toBe('failed');
    expect(await db().conversation.count()).toBe(before);
  });

  it('keeps context bounded: a long thread still answers', async () => {
    let threadId: string | undefined;
    for (let i = 0; i < 5; i++) threadId = (await ask(viewer, 'Which topics are most common?', threadId)).threadId;
    const thread = (await get(app, viewer, `/v1/chat/threads/${threadId}`)).json<{ messages: Message[] }>();
    expect(thread.messages).toHaveLength(10);
  });
});

describe('chat accounting', () => {
  it('every model call behind an answer is in the call ledger, outside any run, and the thread is named after the question', async () => {
    const org = tenants.harborview!.organizationId;
    const before = await db().llmCall.count({ where: { organizationId: org, runId: null } });
    const { threadId } = await ask(viewer, 'Which topics are rising in the last 30 days?', (await post(viewer, '/v1/chat/threads', {})).json<{ id: string }>().id);
    const calls = await db().llmCall.findMany({ where: { organizationId: org, runId: null }, orderBy: { createdAt: 'asc' } });
    expect(calls.length - before).toBeGreaterThanOrEqual(1);
    expect(calls.slice(before).map((c) => c.purpose)).toEqual(expect.arrayContaining(['chat.plan']));
    for (const c of calls.slice(before)) expect(c).toMatchObject({ provider: 'mock', taskId: null, status: 'succeeded' });
    const thread = (await app.inject({ method: 'GET', url: `/v1/chat/threads/${threadId}`, headers: { authorization: `Bearer ${viewer}` } })).json<{ title: string }>();
    expect(thread.title).toBe('Which topics are rising in the last 30 days?');
  });
});

describe('chat access', () => {
  it("threads are private to their owner; other users and tenants get 404", async () => {
    const { threadId } = await ask(analyst, 'Which topics are most common?');
    expect((await get(app, viewer, `/v1/chat/threads/${threadId}`)).statusCode).toBe(404);
    expect((await get(app, other, `/v1/chat/threads/${threadId}`)).statusCode).toBe(404);
    expect((await post(other, `/v1/chat/threads/${threadId}/messages`, { question: 'hello' })).statusCode).toBe(404);
    expect((await get(app, other, '/v1/chat/threads')).json<{ items: unknown[] }>().items).toEqual([]);
    expect((await get(app, analyst, '/v1/chat/threads/not-a-uuid')).statusCode).toBe(404);
  });

  it("another tenant's chat sees only its own (empty) data", async () => {
    const { message } = await ask(other, 'Which topics are most common?');
    expect(message.status).toBe('insufficient_evidence');
    expect(JSON.stringify(message)).not.toContain(tenants.harborview!.organizationId);
  });

  it('validates questions and requires a session', async () => {
    const id = (await post(analyst, '/v1/chat/threads', {})).json<{ id: string }>().id;
    expect((await post(analyst, `/v1/chat/threads/${id}/messages`, { question: '' })).statusCode).toBe(422);
    expect((await post(analyst, `/v1/chat/threads/${id}/messages`, { question: 'x'.repeat(1_001) })).statusCode).toBe(422);
    expect((await post(analyst, `/v1/chat/threads/${id}/messages`, { question: 'ok', tools: ['sql'] })).statusCode).toBe(422);
    expect((await app.inject({ method: 'GET', url: '/v1/chat/threads' })).statusCode).toBe(401);
  });
});
