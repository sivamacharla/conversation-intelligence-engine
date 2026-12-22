/**
 * Findings R301, R311, R312 and unbounded job retries (audit of bad1d6b), against real PostgreSQL,
 * Redis and a running worker. A dead worker is represented by the rows it leaves behind; the
 * process-kill test (crash.test.ts) kills real processes.
 */
import { mockHandlers } from '@cie/agents';
import { ACTION_TOPIC, createIngestionJob, decideAction, executeAction, getAction, proposeAction, type SeededTenant } from '@cie/db';
import { MockProvider } from '@cie/providers';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearPrefix, db, resetData, startTestWorker, testConfig, waitFor, type TestWorker } from './helpers';

let harbor: SeededTenant;
const workers: TestWorker[] = [];
const user = (role: string) => Object.values(harbor.users).find((u) => u.role === role)!.userId;
const start = async (options: Parameters<typeof startTestWorker>[1] = {}, env: Record<string, string> = {}) => {
  const w = await startTestWorker(testConfig({ ORPHAN_AFTER_MS: '60000', ...env }), options);
  workers.push(w);
  return w;
};
const statusOf = async (id: string) => (await getAction(db(), harbor.organizationId, id))!.status;
const tickets = (id: string) => db().mockTicket.count({ where: { proposalId: id } });

beforeEach(async () => {
  harbor = (await resetData()).harborview!;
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

async function approved(): Promise<string> {
  const tax = (await db().taxonomyVersion.findFirst({ where: { organizationId: harbor.organizationId } })) ?? (await db().taxonomyVersion.create({ data: { organizationId: harbor.organizationId, version: 1, source: 'fixture', sampleSize: 0 } }));
  const insight = await db().insight.create({ data: { organizationId: harbor.organizationId, taxonomyVersionId: tax.id, kind: 'high_unresolved_rate', title: 'Low resolution: Home Internet', description: '40 of 100 conversations about Home Internet were not resolved.', status: 'confirmed', basis: { from: '2026-09-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', minSupport: 10, group: 'Home Internet' }, evidence: [], dedupeKey: crypto.randomUUID() } });
  const p = await proposeAction(db(), harbor.organizationId, user('analyst'), insight.id, new MockProvider({ handlers: mockHandlers }));
  await decideAction(db(), harbor.organizationId, user('approver'), p.id, 'approve');
  return p.id;
}
/** The rows a worker leaves when it dies after claiming: executing, attempt counted, everything old. */
async function abandon(id: string, attempt: number) {
  await db().outboxEvent.updateMany({ data: { publishedAt: new Date() } });
  await db().$executeRaw`INSERT INTO action_executions (id, organization_id, proposal_id, status, attempt, created_at, updated_at)
    VALUES (gen_random_uuid(), ${harbor.organizationId}::uuid, ${id}::uuid, 'running', ${attempt}, now() - interval '1 hour', now() - interval '1 hour')`;
  await db().$executeRaw`UPDATE action_proposals SET status = 'executing', updated_at = now() - interval '1 hour' WHERE id = ${id}::uuid`;
}

describe('R301 an approved action survives a dead worker', () => {
  it('one left executing is recovered and executed exactly once', async () => {
    const id = await approved();
    await abandon(id, 1);
    const w = await start();
    await w.reconcileOnce();
    await waitFor('recovery', async () => (await statusOf(id)) === 'executed', 10_000);
    expect(await tickets(id)).toBe(1);
    const audit = (await getAction(db(), harbor.organizationId, id))!.audit.map((e) => e.action);
    expect(audit).toContain('execution_lost');
    expect(audit.filter((a) => a === 'executed')).toHaveLength(1);
  });

  it('one that keeps killing its worker stops after the attempt limit, and says so', async () => {
    const id = await approved();
    await abandon(id, 3);
    const w = await start();
    await w.reconcileOnce();
    await waitFor('final failure', async () => (await statusOf(id)) === 'failed', 10_000);
    await new Promise((r) => setTimeout(r, 500));
    expect(await tickets(id)).toBe(0);
    expect((await getAction(db(), harbor.organizationId, id))!.execution).toMatchObject({ attempt: 3, errorCode: 'attempts_exhausted' });
    // A person can still close it.
    expect((await decideAction(db(), harbor.organizationId, user('approver'), id, 'cancel')).action.status).toBe('cancelled');
  });

  it('an approved action whose queue message was lost is announced again', async () => {
    const id = await approved();
    await db().outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    await db().$executeRaw`UPDATE action_proposals SET updated_at = now() - interval '1 hour' WHERE id = ${id}::uuid`;
    const w = await start();
    await w.reconcileOnce();
    await waitFor('execution', async () => (await statusOf(id)) === 'executed', 10_000);
    expect(await tickets(id)).toBe(1);
  });

  it('a recent execution is left alone', async () => {
    const id = await approved();
    await abandon(id, 1);
    await db().$executeRaw`UPDATE action_proposals SET updated_at = now() WHERE id = ${id}::uuid`;
    await db().$executeRaw`UPDATE action_executions SET updated_at = now() WHERE proposal_id = ${id}::uuid`;
    const w = await start();
    await w.reconcileOnce();
    expect(await statusOf(id)).toBe('executing');
  });
});

describe('retry requests', () => {
  const failOnce = async (id: string, until: number) => {
    for (let i = 0; i < until; i++) expect(await executeAction(db(), harbor.organizationId, id, 'w', { fail: () => true })).toBe('failed');
  };
  const pending = () => db().outboxEvent.count({ where: { topic: ACTION_TOPIC, publishedAt: null } });

  it('R311 repeated and concurrent retries queue one execution', async () => {
    const id = await approved();
    await failOnce(id, 1);
    await db().outboxEvent.updateMany({ data: { publishedAt: new Date() } });
    await Promise.all(Array.from({ length: 6 }, () => decideAction(db(), harbor.organizationId, user('approver'), id, 'retry').catch(() => null)));
    expect(await pending()).toBe(1);
    expect((await getAction(db(), harbor.organizationId, id))!.audit.filter((e) => e.action === 'retry_requested')).toHaveLength(1);
  });

  it('R312 a retry beyond the attempt limit is refused, not accepted and ignored', async () => {
    const id = await approved();
    await failOnce(id, 3);
    await expect(decideAction(db(), harbor.organizationId, user('approver'), id, 'retry')).rejects.toMatchObject({ code: 'conflict' });
    expect((await getAction(db(), harbor.organizationId, id))!.audit.filter((e) => e.action === 'retry_requested')).toHaveLength(0);
  });
});

describe('ingestion jobs', () => {
  it('a file that always kills its worker fails after three attempts instead of looping', async () => {
    const { job } = await createIngestionJob(db(), { organizationId: harbor.organizationId, userId: user('analyst'), fileName: 'x.jsonl', byteSize: 1, sha256: 'a'.repeat(64), storagePath: 'nowhere', idempotencyKey: null });
    const w = await start({}, { RELAY_INTERVAL_MS: '60000' });
    for (let i = 0; i < 6; i++) {
      // The claim, then death: no error handler ever runs.
      await db().$executeRaw`UPDATE ingestion_jobs SET status = 'running', attempts = attempts + 1, updated_at = now() - interval '1 hour' WHERE id = ${job.id}::uuid AND status = 'queued'`;
      await w.reconcileOnce();
    }
    expect(await db().ingestionJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: 'failed', attempts: 3, errorCode: 'attempts_exhausted' });
  });
});
