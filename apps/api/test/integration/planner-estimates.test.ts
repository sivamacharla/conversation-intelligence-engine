/**
 * PostgreSQL plans from statistics it collects now and then. Until then it expects about one row for
 * a new customer, and a plan made for one row can be cubic: 1,500 conversations did not finish in 20
 * seconds, against 20 ms with current statistics. The dashboard, chat and insights must not depend on it.
 */
import { createChatToolBackend, generateInsights, intelligenceOverview } from '@cie/db';
import { IntelligenceQuery } from '@cie/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, resetData } from './helpers';
import { Scenario, times } from './scenario';

const TABLES = ['conversations', 'transcript_segments', 'extractions', 'topic_assignments', 'evidence_spans', 'topics'];
const TOPICS = ['billing_dispute', 'outage', 'cancel_service'];
const EACH = 500;
const specs = TOPICS.flatMap((topic, i) => times(EACH, { startedAt: `2026-10-0${i + 1}T00:00:00Z`, topic, product: `Product ${i}`, region: 'West', resolution: i ? 'resolved' : 'unresolved', sentiment: 'neutral' }));
const window = IntelligenceQuery.parse({ from: '2026-09-01T00:00:00Z', to: '2026-11-01T00:00:00Z' });
/** Far above what a sound plan needs (about 20 ms) and far below what the cubic one took. */
const LIMIT_MS = 2_500;

let organizationId: string;
let userId: string;

beforeAll(async () => {
  const tenants = await resetData();
  // Hold the moment between a burst of writes and the next automatic ANALYZE.
  for (const t of TABLES) await db().$executeRawUnsafe(`ALTER TABLE ${t} SET (autovacuum_enabled = false)`);
  await (await Scenario.create(db(), tenants['cedar-ridge']!, TOPICS, 1)).add(specs);
  await db().$executeRawUnsafe('ANALYZE');
  organizationId = tenants.harborview!.organizationId;
  userId = (await db().membership.findFirstOrThrow({ where: { organizationId, role: 'analyst' } })).userId;
  await (await Scenario.create(db(), tenants.harborview!, TOPICS, 1)).add(specs);
});
afterAll(async () => {
  for (const t of TABLES) await db().$executeRawUnsafe(`ALTER TABLE ${t} RESET (autovacuum_enabled)`);
});

describe('a new customer in a database that already holds another one', () => {
  it('PostgreSQL really has no statistics about them yet', async () => {
    const [row] = await db().$queryRaw<Array<{ known: boolean }>>`
      SELECT coalesce(bool_or(most_common_vals::text LIKE ${`%${organizationId}%`}), false) AS known FROM pg_stats WHERE attname = 'organization_id' AND tablename = ANY(${TABLES})`;
    expect(row!.known).toBe(false);
  });

  it('gets the dashboard in time, with exact counts', async () => {
    const o = await intelligenceOverview(db(), organizationId, window, LIMIT_MS);
    expect([o.coverage.population, o.coverage.analysed]).toEqual([3 * EACH, 3 * EACH]);
    expect(o.topics.filter((t) => t.current.count > 0).map((t) => [t.key, t.current.count]).sort()).toEqual(TOPICS.map((t) => [t, EACH]).sort());
  });

  it('gets chat answers in time', async () => {
    const chat = createChatToolBackend(db(), organizationId, { timeoutMs: LIMIT_MS });
    const rates = await chat.run('rate_by_group', { metric: 'unresolved_rate', dimension: 'product' });
    expect(rates.scope).toMatchObject({ uploaded: 3 * EACH, analysed: 3 * EACH });
    for (const args of [{ topic: 'billing_dispute' }, { field: 'resolution', value: 'unresolved' }]) {
      const { evidence } = await chat.run('find_evidence', args);
      expect(evidence.length).toBeGreaterThan(0);
      expect(new Set(evidence.map((e) => e.conversationId)).size).toBe(evidence.length);
    }
  });

  it('gets insights with quotes in time', async () => {
    const started = performance.now();
    const insights = await generateInsights(db(), organizationId, userId, window);
    expect(performance.now() - started).toBeLessThan(2 * LIMIT_MS);
    expect(insights.some((i) => i.evidence.length > 0)).toBe(true);
  });
});
