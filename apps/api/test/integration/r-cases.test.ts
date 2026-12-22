/**
 * Integration findings R302-R314 (audit of bad1d6b), on real PostgreSQL and over HTTP. Each test
 * states the behaviour that must hold; all were run against bad1d6b before the fix.
 */
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SeededTenant } from '@cie/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, db, get, HARBOR, login, resetData } from './helpers';
import { Scenario, times } from './scenario';

let app: FastifyInstance;
let harbor: SeededTenant;
const tok: Record<string, string> = {};
const post = (token: string, url: string, payload: unknown = {}, target = app) => target.inject({ method: 'POST', url, payload: payload as object, headers: { authorization: `Bearer ${token}` } });
interface InsightRow { id: string; kind: string; status: string; basis: { rate: { numerator: number; denominator: number }; topic?: string; product?: string }; evidence: Array<{ conversationId: string; quote: string }> }
interface Message { id: string; role: string; content: string; status: string | null; toolResults: Array<{ evidence: Array<{ quote: string; conversationId: string }>; facts: Array<Record<string, unknown>>; data?: unknown }> | null }

const NOW = '2026-11-20T08:00:00.000Z';
const BEFORE = '2026-10-20T08:00:00.000Z';
const WINDOW = { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };

beforeAll(async () => {
  app = (await createTestApp()).app;
});
beforeEach(async () => {
  harbor = (await resetData()).harborview!;
  for (const [k, email] of Object.entries({ analyst: HARBOR.analyst, viewer: HARBOR.viewer, approver: 'approver@harborview.example' })) tok[k] = await login(app, email);
});
afterAll(async () => {
  await app.close();
});

const generate = async (query: object): Promise<InsightRow[]> => {
  const res = await post(tok.analyst!, '/v1/insights/generate', query);
  expect(res.statusCode).toBe(200);
  return res.json<{ items: InsightRow[] }>().items;
};
const newThread = async (token = tok.viewer!, target = app) => (await post(token, '/v1/chat/threads', {}, target)).json<{ id: string }>().id;

describe('insight evidence and identity', () => {
  /** Billing rises from 10 of 100 to 40 of 100. The earlier conversations have the lowest ids. */
  async function rising(topicReview: 'accepted' | 'needs_review' = 'accepted') {
    const s = await Scenario.create(db(), harbor, ['billing_dispute', 'service_outage']);
    const early = await s.add([...times(10, { idPrefix: '0000', startedAt: BEFORE, topic: 'billing_dispute', product: 'Mobile Plans', region: 'West', quote: 'An old complaint.' }), ...times(90, { startedAt: BEFORE, topic: 'service_outage', product: 'Home Internet', region: 'East' })]);
    const late = await s.add([
      ...times(30, { idPrefix: 'ffff', startedAt: NOW, topic: 'billing_dispute', topicReview, product: 'Mobile Plans', region: 'West', quote: 'I was charged twice.' }),
      ...times(10, { idPrefix: 'eeee', startedAt: NOW, topic: 'billing_dispute', topicReview, product: 'Home Internet', region: 'East', quote: 'My bill is wrong.' }),
      ...times(60, { startedAt: NOW, topic: 'service_outage', product: 'Home Internet', region: 'East' }),
    ]);
    return { s, early: new Set(early), late: new Set(late) };
  }

  it('R302 every quote comes from the selected window', async () => {
    const { late } = await rising();
    const [insight] = (await generate(WINDOW)).filter((i) => i.kind === 'topic_rising');
    expect(insight!.evidence.length).toBeGreaterThan(0);
    for (const e of insight!.evidence) expect(late.has(e.conversationId)).toBe(true);
  });

  it('R302 every quote matches the product filter', async () => {
    await rising();
    const [insight] = (await generate({ ...WINDOW, product: 'Home Internet', minSupport: 5 })).filter((i) => i.kind === 'topic_rising');
    expect(insight!.evidence.length).toBeGreaterThan(0);
    for (const e of insight!.evidence) expect(e.quote).toBe('My bill is wrong.');
  });

  it('R303 the same window with different filters gives different insights with their own numbers', async () => {
    await rising();
    const all = (await generate(WINDOW)).find((i) => i.kind === 'topic_rising')!;
    const internet = (await generate({ ...WINDOW, product: 'Home Internet', minSupport: 5 })).find((i) => i.kind === 'topic_rising')!;
    expect(internet.id).not.toBe(all.id);
    expect(all.basis.rate).toMatchObject({ numerator: 40, denominator: 100 });
    expect(internet.basis.rate).toMatchObject({ numerator: 10, denominator: 70 });
    // The same query again is still the same insight.
    expect((await generate(WINDOW)).find((i) => i.kind === 'topic_rising')!.id).toBe(all.id);
  });

  it('R304 quotes from replaced extractions are not used', async () => {
    const s = await Scenario.create(db(), harbor, ['billing_dispute', 'service_outage', 'cancellation']);
    // First read as cancellations, then corrected to outages by a newer extraction.
    await s.add(times(12, { startedAt: NOW, topic: 'service_outage', quote: 'The line is dead.', earlier: [{ topic: 'cancellation', quote: 'Outdated cancellation quote.' }] }));
    const id = await newThread();
    const res = await post(tok.viewer!, `/v1/chat/threads/${id}/messages`, { question: 'Why are customers cancelling?' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('Outdated cancellation quote');
  });

  it('R305 a rise that rests on unverified topics is a hypothesis, not confirmed', async () => {
    await rising('needs_review');
    const found = (await generate(WINDOW)).filter((i) => i.kind === 'topic_rising');
    for (const i of found) expect(i.status).toBe('hypothesis');
    expect(found.length).toBeGreaterThan(0);
  });

  it('R305 a rise that holds on verified topics alone is confirmed', async () => {
    await rising();
    expect((await generate(WINDOW)).find((i) => i.kind === 'topic_rising')!.status).toBe('confirmed');
  });
});

describe('statistics', () => {
  it('R313 the unresolved rate means the same thing on the dashboard and in chat', async () => {
    const s = await Scenario.create(db(), harbor, ['service_outage']);
    await s.add([
      ...times(12, { startedAt: NOW, topic: 'service_outage', product: 'Home Internet', resolution: 'resolved' }),
      ...times(4, { startedAt: NOW, topic: 'service_outage', product: 'Home Internet', resolution: 'unresolved' }),
      ...times(3, { startedAt: NOW, topic: 'service_outage', product: 'Home Internet', resolution: 'escalated' }),
      ...times(1, { startedAt: NOW, topic: 'service_outage', product: 'Home Internet', resolution: 'callback_scheduled' }),
    ]);
    const overview = (await get(app, tok.viewer!, `/v1/intelligence/overview?${new URLSearchParams(WINDOW).toString()}`)).json<{ resolution: { overall: { numerator: number; denominator: number } } }>();
    const { numerator, denominator } = overview.resolution.overall;
    const id = await newThread();
    const answer = (await post(tok.viewer!, `/v1/chat/threads/${id}/messages`, { question: 'Which products have the highest unresolved rate?' })).json<{ message: Message }>().message;
    expect(answer.content).toContain(`${denominator - numerator} of ${denominator}`);
  });

  it('R314 one of twelve unchanged topics is not called a trend by chance', async () => {
    const keys = Array.from({ length: 12 }, (_, i) => `topic_${String.fromCharCode(97 + i)}`);
    const s = await Scenario.create(db(), harbor, keys);
    // topic_a goes from 9 to 22 of 300: p = 0.017 alone, unremarkable among twelve.
    const counts = (first: number) => [first, ...Array.from({ length: 11 }, (_, i) => Math.floor((300 - first) / 11) + (i < (300 - first) % 11 ? 1 : 0))];
    await s.add(counts(9).flatMap((n, i) => times(n, { startedAt: BEFORE, topic: keys[i]! })));
    await s.add(counts(22).flatMap((n, i) => times(n, { startedAt: NOW, topic: keys[i]! })));
    const overview = (await get(app, tok.viewer!, `/v1/intelligence/overview?${new URLSearchParams(WINDOW).toString()}`)).json<{ topics: Array<{ key: string; trend: string; change: { pValue: number } }> }>();
    const a = overview.topics.find((t) => t.key === 'topic_a')!;
    expect(a.change.pValue).toBeLessThan(0.05);
    expect(overview.topics.map((t) => t.trend)).toEqual(keys.map(() => 'stable'));
  });
});

const PII = { email: 'jordan.lee@example.com', phone: '415-555-0134', card: '4111 1111 1111 1111' };
const noPii = (text: string) => {
  for (const v of Object.values(PII)) expect(text).not.toContain(v);
};

/** A local stand-in for a model API: records request bodies and connection closes. Never a real service. */
async function fakeModel(delayMs: number) {
  const bodies: string[] = [];
  let aborted = 0;
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      bodies.push(body);
      const timer = setTimeout(() => {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"fake"}}');
      }, delayMs);
      res.on('close', () => {
        if (!res.writableEnded) aborted++;
        clearTimeout(timer);
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, aborted: () => aborted, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
const modelEnv = (url: string) => ({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'test-only-placeholder', OPENAI_MODEL: 'fake-model', OPENAI_BASE_URL: url, LLM_PRICES: '{"fake-model":{"inputPerMTok":1,"outputPerMTok":1}}' });
/** Paid providers, the fake one included, need spending limits (a route bad1d6b does not have; it ignores this). */
const allowSpending = async (target: FastifyInstance) => target.inject({ method: 'POST', url: '/v1/usage/limits', payload: { dailyCostUsd: 1, monthlyCostUsd: 1 }, headers: { authorization: `Bearer ${await login(target, HARBOR.admin)}` } });

describe('personal data and lifecycle of chat', () => {
  it('R306 personal data in a question is masked before it is stored or used as a title', async () => {
    const id = await newThread();
    const res = await post(tok.viewer!, `/v1/chat/threads/${id}/messages`, { question: `Topics for ${PII.email}, ${PII.phone}, card ${PII.card}?` });
    expect(res.statusCode).toBe(200);
    noPii(res.body);
    noPii((await get(app, tok.viewer!, `/v1/chat/threads/${id}`)).body);
    noPii((await get(app, tok.viewer!, '/v1/chat/threads')).body);
    noPii(JSON.stringify(await db().chatMessage.findMany()) + JSON.stringify(await db().chatThread.findMany()));
  });

  it('R306 personal data in a question or title never reaches the model provider', async () => {
    const model = await fakeModel(0);
    const t = await createTestApp(modelEnv(model.url));
    try {
      await allowSpending(t.app);
      const token = await login(t.app, HARBOR.viewer);
      const created = await post(token, '/v1/chat/threads', { title: `About ${PII.email}` }, t.app);
      noPii(created.body);
      await post(token, `/v1/chat/threads/${created.json<{ id: string }>().id}/messages`, { question: `Topics for ${PII.email}, ${PII.phone}, card ${PII.card}?` }, t.app);
      expect(model.bodies.length).toBeGreaterThan(0);
      noPii(model.bodies.join('\n'));
    } finally {
      await t.app.close();
      await model.close();
    }
  });

  it('R307 personal data in approval notes is masked in the proposal and the audit trail', async () => {
    const s = await Scenario.create(db(), harbor, ['service_outage']);
    const insight = await db().insight.create({ data: { organizationId: harbor.organizationId, taxonomyVersionId: s.taxonomyVersionId, kind: 'high_unresolved_rate', title: 'Low resolution: Home Internet', description: '40 of 100 conversations were not resolved.', status: 'confirmed', basis: { ...WINDOW, minSupport: 10, group: 'Home Internet' }, evidence: [], dedupeKey: 'r307' } });
    const action = (await post(tok.analyst!, `/v1/insights/${insight.id}/propose`)).json<{ id: string }>();
    const res = await post(tok.approver!, `/v1/actions/${action.id}/approve`, { note: `Call ${PII.phone} or ${PII.email}` });
    expect(res.statusCode).toBe(200);
    noPii(res.body);
    noPii(JSON.stringify(await db().actionProposal.findMany()) + JSON.stringify(await db().auditEvent.findMany()));
  });

  it('R308 a thread longer than 200 messages shows the newest first and pages back to the start', async () => {
    const id = await newThread();
    const thread = await db().chatThread.findUniqueOrThrow({ where: { id } });
    for (let i = 0; i < 450; i++) await db().chatMessage.create({ data: { organizationId: thread.organizationId, threadId: id, role: i % 2 ? 'assistant' : 'user', content: `m${i}`, createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, i)) } });
    const seen: string[] = [];
    let before: string | null | undefined;
    for (let page = 0; page < 20; page++) {
      const body = (await get(app, tok.viewer!, `/v1/chat/threads/${id}${before ? `?before=${encodeURIComponent(before)}` : ''}`)).json<{ messages: Message[]; previousCursor?: string | null }>();
      if (page === 0) expect(body.messages.at(-1)!.content).toBe('m449');
      seen.unshift(...body.messages.map((m) => m.content));
      before = body.previousCursor;
      if (!before) break;
    }
    expect(seen).toEqual(Array.from({ length: 450 }, (_, i) => `m${i}`));
  });

  it('R309 concurrent questions in one thread never interleave', async () => {
    const id = await newThread();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => post(tok.viewer!, `/v1/chat/threads/${id}/messages`, { question: `Which topics are most common? (${i})` })));
    expect(results.every((r) => [200, 409].includes(r.statusCode))).toBe(true);
    expect(results.some((r) => r.statusCode === 200)).toBe(true);
    const { messages } = (await get(app, tok.viewer!, `/v1/chat/threads/${id}`)).json<{ messages: Message[] }>();
    expect(messages.map((m) => m.role)).toEqual(messages.map((_, i) => (i % 2 ? 'assistant' : 'user')));
    // The thread is usable again afterwards.
    expect((await post(tok.viewer!, `/v1/chat/threads/${id}/messages`, { question: 'Which topics are most common?' })).statusCode).toBe(200);
  });

  it('R310 a client that disconnects after sending its question stops the model call, and nothing is saved', async () => {
    const model = await fakeModel(5_000);
    const t = await createTestApp(modelEnv(model.url));
    try {
      await allowSpending(t.app);
      const token = await login(t.app, HARBOR.viewer);
      const id = await newThread(token, t.app);
      await t.app.listen({ port: 0, host: '127.0.0.1' });
      const body = JSON.stringify({ question: 'Which topics are most common?' });
      const req = httpRequest({ host: '127.0.0.1', port: (t.app.server.address() as AddressInfo).port, method: 'POST', path: `/v1/chat/threads/${id}/messages`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
      req.on('error', () => undefined);
      req.end(body);
      const until = async (what: () => boolean, ms: number) => {
        for (const end = Date.now() + ms; Date.now() < end && !what(); ) await new Promise((r) => setTimeout(r, 25));
        return what();
      };
      expect(await until(() => model.bodies.length === 1, 3_000)).toBe(true);
      req.destroy();
      expect(await until(() => model.aborted() === 1, 2_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 200));
      expect(await db().chatMessage.count({ where: { threadId: id } })).toBe(0);
    } finally {
      await t.app.close();
      await model.close();
    }
  });
});
