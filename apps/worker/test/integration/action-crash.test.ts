/**
 * Phase 5: a worker that dies between any two durable steps of an action. After recovery the action
 * must be carried out exactly once, must not stay stuck, and a worker that lost its lease must not
 * be able to commit.
 */
import { mockHandlers } from '@cie/agents';
import { ACTION_TOPIC, decideAction, executeAction, getAction, proposeAction, reconcileActions, relayOutbox, WorkerCrash, type SeededTenant } from '@cie/db';
import { MockProvider } from '@cie/providers';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { publishEvent } from '../../src/queue';
import { db, resetData } from './helpers';

let harbor: SeededTenant;
const user = (role: string) => Object.values(harbor.users).find((u) => u.role === role)!.userId;
beforeEach(async () => {
  harbor = (await resetData()).harborview!;
});
afterAll(async () => {
  await db().$disconnect();
});

async function approved(): Promise<string> {
  const tax = await db().taxonomyVersion.create({ data: { organizationId: harbor.organizationId, version: 1, source: 'fixture', sampleSize: 0 } });
  const insight = await db().insight.create({ data: { organizationId: harbor.organizationId, taxonomyVersionId: tax.id, kind: 'high_unresolved_rate', title: 'Low resolution: Home Internet', description: '40 of 100 conversations were not resolved.', status: 'confirmed', basis: { from: '2026-09-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', minSupport: 10, group: 'Home Internet' }, evidence: [], dedupeKey: crypto.randomUUID() } });
  const p = await proposeAction(db(), harbor.organizationId, user('analyst'), insight.id, new MockProvider({ handlers: mockHandlers }));
  await decideAction(db(), harbor.organizationId, user('approver'), p.id, 'approve');
  return p.id;
}
const run = (id: string, worker: string, options: Parameters<typeof executeAction>[4] = {}) => executeAction(db(), harbor.organizationId, id, worker, options);
const detail = async (id: string) => (await getAction(db(), harbor.organizationId, id))!;
const expireLease = (id: string) => db().$executeRaw`UPDATE action_executions SET lease_expires_at = now() - interval '1 second' WHERE proposal_id = ${id}::uuid`;
const crashAt = (step: string) => (s: string) => {
  if (s === step) throw new WorkerCrash('killed');
};
/** What a restarted system does: sweep, then deliver every queued message (some more than once). */
async function recover(id: string): Promise<void> {
  await expireLease(id);
  await reconcileActions(db(), { staleAfterMs: 60_000 });
  await Promise.all([run(id, 'w2'), run(id, 'w3'), run(id, 'w4')]);
}

describe('a worker dies', () => {
  it.each(['claimed', 'before_commit', 'committed'] as const)('after "%s": exactly one ticket, never stuck', async (step) => {
    const id = await approved();
    await expect(run(id, 'w1', { onStep: crashAt(step) })).rejects.toBeInstanceOf(WorkerCrash);
    expect((await detail(id)).status).toBe(step === 'committed' ? 'executed' : 'executing');
    await recover(id);
    const after = await detail(id);
    expect(after.status).toBe('executed');
    expect(await db().mockTicket.count({ where: { proposalId: id } })).toBe(1);
    expect(after.audit.filter((e) => e.action === 'executed')).toHaveLength(1);
    expect(after.execution!.attempt).toBe(step === 'committed' ? 1 : 2);
  });

  it('every time: it stops after three attempts, visibly failed, with no ticket', async () => {
    const id = await approved();
    for (let i = 0; i < 6; i++) {
      await run(id, `w${i}`, { onStep: crashAt('claimed') }).catch(() => undefined);
      await expireLease(id);
      await reconcileActions(db(), { staleAfterMs: 60_000 });
    }
    const after = await detail(id);
    expect(after).toMatchObject({ status: 'failed', execution: { attempt: 3, errorCode: 'attempts_exhausted' } });
    expect(await db().mockTicket.count()).toBe(0);
    expect(after.audit.filter((e) => e.action === 'execution_lost')).toHaveLength(3);
  });
});

describe('fencing', () => {
  it('a worker that lost its lease commits nothing, even while the new owner is still working', async () => {
    const id = await approved();
    const outcomes: string[] = [];
    const slow = await run(id, 'slow', {
      onStep: async (step) => {
        if (step !== 'claimed') return;
        // The slow worker stalls here; meanwhile its lease expires and another worker finishes the job.
        await expireLease(id);
        await reconcileActions(db(), { staleAfterMs: 60_000 });
        outcomes.push(await run(id, 'fast'));
      },
    });
    expect({ slow, fast: outcomes }).toEqual({ slow: 'skipped', fast: ['executed'] });
    expect(await db().mockTicket.count({ where: { proposalId: id } })).toBe(1);
    expect((await detail(id)).audit.filter((e) => e.action === 'executed')).toHaveLength(1);
  });

  it('a failure reported by a worker that lost its lease changes nothing', async () => {
    const id = await approved();
    const slow = await run(id, 'slow', {
      fail: () => true,
      onStep: async (step) => {
        if (step !== 'claimed') return;
        await expireLease(id);
        await reconcileActions(db(), { staleAfterMs: 60_000 });
        await run(id, 'fast');
      },
    });
    expect(slow).toBe('skipped');
    expect((await detail(id)).status).toBe('executed');
  });

  it('a long execution keeps its lease through heartbeats', async () => {
    const id = await approved();
    const outcome = await run(id, 'w1', { leaseMs: 900, onStep: (s) => (s === 'claimed' ? new Promise((r) => setTimeout(r, 2_000)) : undefined) });
    expect(outcome).toBe('executed');
  });

  it('twenty concurrent deliveries execute once', async () => {
    const id = await approved();
    const outcomes = await Promise.all(Array.from({ length: 20 }, (_, i) => run(id, `w${i}`)));
    expect(outcomes.filter((o) => o === 'executed')).toHaveLength(1);
    expect(await db().mockTicket.count()).toBe(1);
  });

  it('many reconcilers at once recover an action once', async () => {
    const id = await approved();
    await run(id, 'w1', { onStep: crashAt('claimed') }).catch(() => undefined);
    await db().outboxEvent.deleteMany({});
    await expireLease(id);
    const sweeps = await Promise.all(Array.from({ length: 8 }, () => reconcileActions(db(), { staleAfterMs: 60_000 })));
    expect(sweeps.reduce((n, s) => n + s.recovered, 0)).toBe(1);
    expect(await db().outboxEvent.count({ where: { topic: ACTION_TOPIC } })).toBe(1);
  });
});

describe('outbox dead letters', () => {
  const queue = () => {
    const added: string[] = [];
    return { added, q: { add: (name: string) => (added.push(name), Promise.resolve()) } as unknown as Parameters<typeof publishEvent>[0] };
  };
  it('events that can never be published are set aside with a reason, and good ones behind them still go out', async () => {
    const { q, added } = queue();
    const organizationId = harbor.organizationId;
    await db().outboxEvent.createMany({ data: [...Array.from({ length: 120 }, (_, i) => ({ organizationId, topic: i % 2 ? 'no.such.topic' : ACTION_TOPIC, payload: { proposalId: 'not-a-uuid' } })), { organizationId, topic: ACTION_TOPIC, payload: { proposalId: crypto.randomUUID() }, availableAt: new Date(Date.now() - 1) }] });
    await db().$executeRaw`UPDATE outbox_events SET available_at = now() - interval '1 hour' WHERE payload->>'proposalId' = 'not-a-uuid'`;
    for (let i = 0; i < 3; i++) await relayOutbox(db(), (e) => publishEvent(q, e));
    expect(added).toEqual(['action']);
    const dead = await db().outboxEvent.findMany({ where: { deadLetteredAt: { not: null } } });
    expect(dead).toHaveLength(120);
    expect(new Set(dead.map((d) => d.lastError))).toEqual(new Set(['cannot be published: unknown topic', 'cannot be published: malformed payload']));
  });

  it('an unreachable queue never dead-letters: the event waits longer each time and is sent when it is back', async () => {
    await db().outboxEvent.create({ data: { organizationId: harbor.organizationId, topic: ACTION_TOPIC, payload: { proposalId: crypto.randomUUID() } } });
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      await relayOutbox(db(), () => Promise.reject(new Error('ECONNREFUSED')));
      const e = await db().outboxEvent.findFirstOrThrow();
      expect(e.deadLetteredAt).toBeNull();
      waits.push(e.availableAt.getTime() - Date.now());
      await db().outboxEvent.updateMany({ data: { availableAt: new Date(Date.now() - 1) } });
    }
    expect(waits[3]).toBeGreaterThan(waits[0]!);
    const { q, added } = queue();
    await relayOutbox(db(), (e) => publishEvent(q, e));
    expect(added).toEqual(['action']);
  });
});
