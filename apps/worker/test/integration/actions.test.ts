/**
 * Planner → validator → human approval → executor → audit, against real PostgreSQL and Redis.
 */
import { mockHandlers } from '@cie/agents';
import { decideAction, executeAction, expireActions, getAction, proposeAction, type SeededTenant } from '@cie/db';
import { MockProvider } from '@cie/providers';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTaskQueue, redisConnection } from '../../src/queue';
import { clearPrefix, createRun, db, ingestSynthetic, resetData, startTestWorker, testConfig, waitFor, waitForRun, type TestWorker } from './helpers';

let harbor: SeededTenant;
let cedar: SeededTenant;
const workers: TestWorker[] = [];
const provider = () => new MockProvider({ handlers: mockHandlers });
const userOf = (t: SeededTenant, role: string) => Object.values(t.users).find((u) => u.role === role)!.userId;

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

/** A taxonomy and an insight to act on (written directly; insight generation is tested in the API suite). */
async function insightFixture(evidence: Array<{ conversationId: string; segmentId: string; quote: string }> = []) {
  await ingestSynthetic(harbor, 6, 501);
  const runId = await createRun(harbor, { scope: { latest: 6 }, options: { sampleSize: 6 } });
  const w = await startTestWorker(testConfig());
  workers.push(w);
  await waitForRun(runId);
  const taxonomy = await db().taxonomyVersion.findFirstOrThrow({ where: { runId } });
  return db().insight.create({
    data: {
      organizationId: harbor.organizationId,
      taxonomyVersionId: taxonomy.id,
      kind: 'high_unresolved_rate',
      title: 'Low resolution: Home Internet',
      description: '40 of 100 conversations about Home Internet with a verified outcome were not resolved.',
      status: 'confirmed',
      basis: { from: '2026-09-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', minSupport: 10, group: 'Home Internet' },
      evidence,
      dedupeKey: `fixture:${crypto.randomUUID()}`,
    },
  });
}

describe('proposal, approval and execution', () => {
  it('an approved action executes once, creating exactly one mock ticket, with a complete audit trail', async () => {
    const insight = await insightFixture();
    const proposed = await proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, provider());
    expect(proposed).toMatchObject({ status: 'pending_approval', validation: { passed: true, problems: [] }, actionType: 'support_ticket' });
    const { action, replayed } = await decideAction(db(), harbor.organizationId, userOf(harbor, 'approver'), proposed.id, 'approve', 'Looks right.');
    expect(replayed).toBe(false);
    expect(action.status).toBe('approved');
    await waitFor('execution', async () => (await getAction(db(), harbor.organizationId, proposed.id))!.status === 'executed');
    expect(await db().mockTicket.count({ where: { proposalId: proposed.id } })).toBe(1);
    const final = (await getAction(db(), harbor.organizationId, proposed.id))!;
    expect(final.audit.map((e) => [e.actorType, e.action])).toEqual([
      ['user', 'proposal_requested'],
      ['agent', 'proposed'],
      ['system', 'validation_passed'],
      ['system', 'awaiting_approval'],
      ['user', 'approved'],
      ['system', 'execution_started'],
      ['system', 'executed'],
    ]);
    expect(final.audit.find((e) => e.action === 'approved')).toMatchObject({ actorType: 'user', actorId: userOf(harbor, 'approver') });
    expect(final.execution).toMatchObject({ status: 'succeeded', attempt: 1 });
  });

  it('replayed queue messages and repeated approvals never execute twice', async () => {
    const insight = await insightFixture();
    const p = await proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, provider());
    const approvals = await Promise.all(Array.from({ length: 8 }, () => decideAction(db(), harbor.organizationId, userOf(harbor, 'admin'), p.id, 'approve')));
    expect(approvals.filter((a) => !a.replayed)).toHaveLength(1);
    expect(await db().outboxEvent.count({ where: { topic: 'action.execute' } })).toBe(1);
    await waitFor('execution', async () => (await getAction(db(), harbor.organizationId, p.id))!.status === 'executed');
    // Replay the execution message under new job ids, and call the executor directly too.
    const w = workers[0]!;
    const queue = createTaskQueue(redisConnection(w.config.REDIS_URL), w.config.QUEUE_PREFIX);
    for (let i = 0; i < 3; i++) await queue.add('action', { organizationId: harbor.organizationId, proposalId: p.id }, { jobId: crypto.randomUUID() });
    await queue.close();
    expect(await executeAction(db(), harbor.organizationId, p.id, 'direct')).toBe('skipped');
    await new Promise((r) => setTimeout(r, 500));
    expect(await db().mockTicket.count({ where: { proposalId: p.id } })).toBe(1);
    expect((await db().actionExecution.findUniqueOrThrow({ where: { proposalId: p.id } })).attempt).toBe(1);
  });

  it('a failed execution is retried automatically and succeeds without a second ticket', async () => {
    const insight = await insightFixture();
    await workers.splice(0)[0]!.stop();
    const w = await startTestWorker(testConfig(), { failAction: (attempt) => attempt === 1 });
    workers.push(w);
    const p = await proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, provider());
    await decideAction(db(), harbor.organizationId, userOf(harbor, 'approver'), p.id, 'approve');
    await waitFor('retry to succeed', async () => (await getAction(db(), harbor.organizationId, p.id))!.status === 'executed', 30_000);
    const final = (await getAction(db(), harbor.organizationId, p.id))!;
    expect(final.execution).toMatchObject({ status: 'succeeded', attempt: 2 });
    expect(final.audit.map((e) => e.action)).toEqual(expect.arrayContaining(['execution_failed', 'executed']));
    expect(await db().mockTicket.count({ where: { proposalId: p.id } })).toBe(1);
  });

  it('an approval after the deadline expires the proposal; the sweep expires the rest', async () => {
    const insight = await insightFixture();
    const late = await proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, provider(), { ttlMs: -1 });
    await expect(decideAction(db(), harbor.organizationId, userOf(harbor, 'approver'), late.id, 'approve')).rejects.toMatchObject({ code: 'conflict' });
    const expired = (await getAction(db(), harbor.organizationId, late.id))!;
    expect(expired.status).toBe('expired');
    expect(expired.audit.at(-1)).toMatchObject({ action: 'expired', actorType: 'system' });
    expect(await db().outboxEvent.count({ where: { topic: 'action.execute' } })).toBe(0);
    // A second proposal for the same insight is allowed once the first is no longer live.
    const second = await proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, provider(), { ttlMs: -1 });
    expect(await expireActions(db())).toBe(1);
    expect((await getAction(db(), harbor.organizationId, second.id))!.status).toBe('expired');
  });

  it('duplicates are refused; reject needs a decision on a pending proposal; cancel stops an approved one before it runs', async () => {
    const insight = await insightFixture();
    await workers.splice(0)[0]!.stop(); // no worker: approved actions stay approved
    const p = await proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, provider());
    await expect(proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, provider())).rejects.toMatchObject({ code: 'conflict', details: { duplicate: true } });
    await decideAction(db(), harbor.organizationId, userOf(harbor, 'approver'), p.id, 'approve');
    const cancelled = await decideAction(db(), harbor.organizationId, userOf(harbor, 'approver'), p.id, 'cancel', 'Not now.');
    expect(cancelled.action.status).toBe('cancelled');
    await expect(decideAction(db(), harbor.organizationId, userOf(harbor, 'approver'), p.id, 'reject', 'too late')).rejects.toMatchObject({ code: 'conflict' });
    expect(await executeAction(db(), harbor.organizationId, p.id, 'w')).toBe('skipped');
    expect(await db().mockTicket.count()).toBe(0);
  });

  it('a planner that follows instructions found in transcripts is stopped before anyone can approve', async () => {
    const insight = await insightFixture();
    const injected = new MockProvider({ handlers: mockHandlers, faults: [{ purpose: 'actions.plan', fault: 'follow_injection' }] });
    const p = await proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, injected);
    expect(p.status).toBe('rejected_by_validator');
    expect(p.validation.problems).toEqual(expect.arrayContaining(['instruction_like_text', 'financial_instruction']));
    await expect(decideAction(db(), harbor.organizationId, userOf(harbor, 'approver'), p.id, 'approve')).rejects.toMatchObject({ code: 'conflict' });
  });

  it('another tenant cannot see, propose on or decide on these records', async () => {
    const insight = await insightFixture();
    const p = await proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, provider());
    await expect(proposeAction(db(), cedar.organizationId, userOf(cedar, 'analyst'), insight.id, provider())).rejects.toMatchObject({ code: 'not_found' });
    await expect(decideAction(db(), cedar.organizationId, userOf(cedar, 'analyst'), p.id, 'approve')).rejects.toMatchObject({ code: 'not_found' });
    expect(await getAction(db(), cedar.organizationId, p.id)).toBeNull();
  });

  it('the audit trail is append-only in the database', async () => {
    const insight = await insightFixture();
    const p = await proposeAction(db(), harbor.organizationId, userOf(harbor, 'analyst'), insight.id, provider());
    const event = await db().auditEvent.findFirstOrThrow({ where: { entityId: p.id } });
    await expect(db().auditEvent.update({ where: { id: event.id }, data: { action: 'tampered' } })).rejects.toThrow();
    await expect(db().auditEvent.delete({ where: { id: event.id } })).rejects.toThrow();
    expect((await db().auditEvent.findUniqueOrThrow({ where: { id: event.id } })).action).toBe(event.action);
  });
});
