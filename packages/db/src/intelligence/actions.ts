import { createHash } from 'node:crypto';
import { actionPlannerAgent, looksLikeInjection, runAgent, sanitizeFreeText, suspectedInjectionSegmentIds, type PlannerInsight } from '@cie/agents';
import { actionProposalMachine, AppError, type ActionDetailDto, type ActionProposalDto, type ActionStatus, type InsightDto, type IntelligenceQuery } from '@cie/contracts';
import type { LlmProvider } from '@cie/providers';
import { Prisma, type PrismaClient } from '@prisma/client';
import { isUniqueViolation } from '../client';
import { lockConversations } from '../deletion';
import { intelligenceOverview, latestExtractions, queryLatest, readOnly, type AnalyticsFilter } from './analytics';

export const ACTION_TOPIC = 'action.execute';
export const DEFAULT_APPROVAL_TTL_MS = 72 * 3_600_000;
export const MAX_EXECUTION_ATTEMPTS = 3;
export const DEFAULT_EXECUTION_LEASE_MS = 30_000;

type Actor = { type: 'user' | 'agent' | 'system'; id: string | null };

async function audit(tx: Prisma.TransactionClient, organizationId: string, actor: Actor, action: string, entity: { type: string; id: string }, from: string | null, to: string | null, details: Prisma.InputJsonValue = {}) {
  await tx.auditEvent.create({ data: { organizationId, actorType: actor.type, actorId: actor.id, action, entityType: entity.type, entityId: entity.id, fromStatus: from, toStatus: to, details } });
}

/** Compare-and-set on the proposal state machine; false when the proposal was not in an allowed state. */
async function transition(tx: Prisma.TransactionClient, organizationId: string, id: string, to: ActionStatus, data: Prisma.ActionProposalUncheckedUpdateManyInput = {}): Promise<boolean> {
  const r = await tx.actionProposal.updateMany({ where: { id, organizationId, status: { in: actionProposalMachine.allowedFrom(to) } }, data: { ...data, status: to } });
  return r.count === 1;
}

async function lockProposal(tx: Prisma.TransactionClient, organizationId: string, id: string): Promise<{ status: ActionStatus; expires_at: Date } | null> {
  const rows = await tx.$queryRaw<Array<{ status: ActionStatus; expires_at: Date }>>`SELECT status, expires_at FROM action_proposals WHERE id = ${id}::uuid AND organization_id = ${organizationId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

// --- insights ---------------------------------------------------------------------------------

/**
 * Turns the analytics overview into insights: topics whose share rose significantly, and groups
 * whose verified resolution rate is significantly below the rest. Each carries its numbers and up
 * to three verified quotes from the same conversations the numbers count. A rising topic is
 * "confirmed" only when the rise also holds on critic-verified topics alone; otherwise it is a
 * hypothesis (R305). The same question (window, filters, minimum support, taxonomy) always gives the
 * same insight, and a different question never reuses one (R303).
 */
export async function generateInsights(prisma: PrismaClient, organizationId: string, userId: string, query: IntelligenceQuery): Promise<InsightDto[]> {
  const o = await intelligenceOverview(prisma, organizationId, query);
  const { from, to, minSupport, product, region, taxonomyVersionId } = o.query;
  const window = { from, to, minSupport, ...(product ? { product } : {}), ...(region ? { region } : {}) };
  const within = [product, region].filter(Boolean).join(', ');
  const scope: AnalyticsFilter = { organizationId, taxonomyVersionId, from: new Date(from), to: new Date(to), product, region };
  const candidates: Array<{ status: InsightDto['status']; kind: 'topic_rising' | 'high_unresolved_rate'; key: string; title: string; description: string; basis: Prisma.InputJsonValue; topic?: string; group?: string; dimension?: 'product' | 'region' }> = [];
  for (const t of o.topics.filter((x) => x.trend === 'rising' && x.key !== 'unclassified')) {
    const confirmed = t.verifiedTrend === 'rising';
    candidates.push({
      kind: 'topic_rising',
      status: confirmed ? 'confirmed' : 'hypothesis',
      key: `topic_rising:${t.key}`,
      title: `${confirmed ? 'Rising' : 'Possibly rising'}: ${t.label}${within ? ` (${within})` : ''}`,
      description: `${t.label} went from ${t.previous.count} of ${t.previous.share.denominator} to ${t.current.count} of ${t.current.share.denominator} analysed conversations between the two windows${within ? ` for ${within}` : ''}. ${confirmed ? 'The rise is statistically significant after correcting for all topics compared, and it holds on verified topics alone.' : 'The rise is significant only when unverified topic classifications are counted, so it is a hypothesis.'}`,
      basis: { ...window, topic: t.key, change: t.change, rate: t.current.share },
      topic: t.key,
    });
  }
  for (const [dimension, groups] of [['product', o.resolution.byProduct], ['region', o.resolution.byRegion]] as const) {
    for (const g of groups) {
      if (!g.versusRest.significant || g.versusRest.difference === null || g.versusRest.difference >= 0 || g.warnings.length) continue;
      const unresolved = g.rate.denominator - g.rate.numerator;
      candidates.push({
        kind: 'high_unresolved_rate',
        // Resolution counts use critic-verified outcomes only.
        status: 'confirmed',
        key: `high_unresolved_rate:${dimension}:${g.group}`,
        title: `Low resolution: ${g.group}`,
        description: `${unresolved} of ${g.rate.denominator} conversations ${dimension === 'product' ? `about ${g.group}` : `in the ${g.group} region`} with a verified outcome were not resolved, significantly more than in other ${dimension === 'product' ? 'products' : 'regions'}.`,
        basis: { ...window, group: g.group, rate: g.rate, change: g.versusRest },
        group: g.group,
        dimension,
      });
    }
  }
  const out: InsightDto[] = [];
  for (const c of candidates) {
    const evidence = await insightEvidence(prisma, scope, c);
    // Hashed, not cut to length: two long keys must not collapse into one.
    const dedupeKey = `${c.kind}:${createHash('sha256').update(JSON.stringify([c.key, from, to, minSupport, product, region, taxonomyVersionId])).digest('hex')}`;
    try {
      await prisma.$transaction(async (tx) => {
        // Quotes of conversations deleted since they were read are left out (P403).
        const alive = await lockConversations(tx, organizationId, evidence.map((e) => e.conversationId));
        await tx.insight.create({
          data: { organizationId, taxonomyVersionId: o.query.taxonomyVersionId, kind: c.kind, title: c.title.slice(0, 200), description: c.description.slice(0, 1_000), status: c.status, basis: c.basis, evidence: evidence.filter((e) => alive.has(e.conversationId)), dedupeKey, createdByUserId: userId },
        });
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    const row = await prisma.insight.findUniqueOrThrow({ where: { organizationId_dedupeKey: { organizationId, dedupeKey } } });
    out.push(toInsight(row));
  }
  return out;
}

/** Quotes behind an insight: verified claims of the current extractions, inside the insight's window and filters. */
async function insightEvidence(prisma: PrismaClient, scope: AnalyticsFilter, c: { topic?: string; group?: string; dimension?: 'product' | 'region' }) {
  const topic = c.topic ?? null;
  const byProduct = c.dimension === 'product' ? (c.group ?? null) : null;
  const byRegion = c.dimension === 'region' ? (c.group ?? null) : null;
  return readOnly(prisma, 5_000, (tx) =>
    queryLatest<{ conversationId: string; externalId: string; segmentId: string; quote: string }>(tx, Prisma.sql`
      WITH ${latestExtractions(scope)}
      SELECT DISTINCT ON (es.conversation_id) es.conversation_id AS "conversationId", c.external_id AS "externalId", es.segment_id AS "segmentId", es.quote
      FROM latest e
      JOIN scope sc ON sc.id = e.conversation_id
      JOIN evidence_spans es ON es.extraction_id = e.id AND es.organization_id = ${scope.organizationId}::uuid
      JOIN conversations c ON c.id = e.conversation_id AND c.organization_id = ${scope.organizationId}::uuid
      LEFT JOIN topic_assignments ta ON ta.extraction_id = e.id AND ta.rank = 0
      LEFT JOIN topics t ON t.id = ta.topic_id
      WHERE (${topic}::text IS NULL OR (es.field = 'topic' AND es.topic_key = ${topic}::text AND t.key = ${topic}::text AND ta.review = 'accepted'))
        AND (${topic}::text IS NOT NULL OR (es.field = 'resolution' AND e.fields->'resolution'->>'value' <> 'resolved' AND e.fields->'resolution'->>'review' = 'accepted'))
        AND (${byProduct}::text IS NULL OR sc.product = ${byProduct}::text)
        AND (${byRegion}::text IS NULL OR sc.region = ${byRegion}::text)
      ORDER BY es.conversation_id, es.start, es.id
      LIMIT 3`),
  );
}

function toInsight(r: { id: string; kind: string; title: string; description: string; status: string; basis: Prisma.JsonValue; evidence: Prisma.JsonValue; createdAt: Date }): InsightDto {
  return { id: r.id, kind: r.kind as InsightDto['kind'], title: r.title, description: r.description, status: r.status as InsightDto['status'], basis: r.basis as InsightDto['basis'], evidence: r.evidence as InsightDto['evidence'], createdAt: r.createdAt.toISOString() };
}

export async function listInsights(prisma: PrismaClient, organizationId: string): Promise<InsightDto[]> {
  const rows = await prisma.insight.findMany({ where: { organizationId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 });
  return rows.map(toInsight);
}

// --- proposals --------------------------------------------------------------------------------

/**
 * Asks the planner for one action for an insight, validates it deterministically and records it
 * as pending approval (or rejected by the validator), with audit events, in one transaction. A
 * second live proposal for the same insight and action type is refused (409, duplicate).
 */
export async function proposeAction(prisma: PrismaClient, organizationId: string, userId: string, insightId: string, provider: LlmProvider, options: { ttlMs?: number; signal?: AbortSignal } = {}): Promise<ActionProposalDto> {
  const insight = await prisma.insight.findFirst({ where: { id: insightId, organizationId } });
  if (!insight) throw new AppError('not_found', 'Insight not found.');
  const evidence = (insight.evidence as Array<{ conversationId: string; segmentId: string; quote: string }>) ?? [];
  // Mark quotes that look like (or are part of) injected instructions, using their whole conversation.
  const segments = await prisma.transcriptSegment.findMany({ where: { organizationId, conversationId: { in: [...new Set(evidence.map((e) => e.conversationId))] } }, orderBy: { segmentIndex: 'asc' }, select: { id: true, segmentIndex: true, speaker: true, text: true, conversationId: true } });
  const suspect = new Set<string>();
  for (const cid of new Set(segments.map((s) => s.conversationId))) {
    for (const id of suspectedInjectionSegmentIds(segments.filter((s) => s.conversationId === cid).map((s) => ({ id: s.id, index: s.segmentIndex, speaker: s.speaker, text: s.text })))) suspect.add(id);
  }
  const basis = insight.basis as { topic?: string; group?: string };
  const plannerInsight: PlannerInsight = {
    id: insight.id,
    kind: insight.kind as PlannerInsight['kind'],
    title: insight.title,
    description: insight.description,
    status: insight.status as PlannerInsight['status'],
    ...(basis.topic ? { topic: basis.topic } : {}),
    ...(basis.group ? { group: basis.group } : {}),
    evidence: evidence.map((e) => ({ segmentId: e.segmentId, quote: e.quote.slice(0, 500), suspect: suspect.has(e.segmentId) || looksLikeInjection(e.quote) })),
  };
  const outcome = await runAgent(actionPlannerAgent, { insight: plannerInsight }, { provider, signal: options.signal, repairAttempts: 1 });
  const proposal = outcome.result;
  const passed = proposal.problems.length === 0;
  const dedupeKey = `${proposal.actionType}:${insight.id}`;
  const id = crypto.randomUUID();
  const agent: Actor = { type: 'agent', id: `${actionPlannerAgent.name}@${actionPlannerAgent.version}` };
  try {
    await prisma.$transaction(async (tx) => {
      await tx.actionProposal.create({
        data: {
          id,
          organizationId,
          insightId: insight.id,
          actionType: proposal.actionType,
          payload: proposal.payload as Prisma.InputJsonValue,
          rationale: proposal.rationale.slice(0, 1_000) || '(none)',
          status: 'proposed',
          validation: { passed, problems: proposal.problems },
          proposedBy: { agent: agent.id, provider: provider.name, model: provider.model, requestedBy: userId },
          dedupeKey,
          expiresAt: new Date(Date.now() + (options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS)),
        },
      });
      // Who did what: the person asked, the agent drafted, the validator checked, the system queued it.
      await audit(tx, organizationId, { type: 'user', id: userId }, 'proposal_requested', { type: 'action_proposal', id }, null, null, { insightId: insight.id });
      await audit(tx, organizationId, agent, 'proposed', { type: 'action_proposal', id }, null, 'proposed', { provider: provider.name, model: provider.model });
      if (!passed) {
        await transition(tx, organizationId, id, 'rejected_by_validator');
        await audit(tx, organizationId, { type: 'system', id: 'validator' }, 'validation_failed', { type: 'action_proposal', id }, 'proposed', 'rejected_by_validator', { problems: proposal.problems });
        return;
      }
      await transition(tx, organizationId, id, 'validated');
      await audit(tx, organizationId, { type: 'system', id: 'validator' }, 'validation_passed', { type: 'action_proposal', id }, 'proposed', 'validated');
      await transition(tx, organizationId, id, 'pending_approval');
      await audit(tx, organizationId, { type: 'system', id: 'workflow' }, 'awaiting_approval', { type: 'action_proposal', id }, 'validated', 'pending_approval');
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AppError('conflict', 'A proposal of this type for this insight is already open.', { duplicate: true });
    throw error;
  }
  return (await getAction(prisma, organizationId, id))!;
}

export type Decision = 'approve' | 'reject' | 'cancel' | 'retry';

/**
 * A human decision. Approving after the deadline expires the proposal instead (409). Approving an
 * already approved, executing or executed proposal again changes nothing and queues nothing
 * (replayed). Approval and the execution request are written in the same transaction.
 */
export async function decideAction(prisma: PrismaClient, organizationId: string, userId: string, id: string, decision: Decision, rawNote?: string): Promise<{ action: ActionDetailDto; replayed: boolean }> {
  const user: Actor = { type: 'user', id: userId };
  const entity = { type: 'action_proposal', id };
  // Notes are free text: masked like transcripts before they reach the proposal or the audit trail (R307).
  const note = rawNote ? sanitizeFreeText(rawNote, 500) : undefined;
  let replayed = false;
  await prisma.$transaction(async (tx) => {
    const p = await lockProposal(tx, organizationId, id);
    if (!p) throw new AppError('not_found', 'Action not found.');
    if (p.status === 'pending_approval' && p.expires_at.getTime() <= Date.now()) {
      await transition(tx, organizationId, id, 'expired');
      await audit(tx, organizationId, { type: 'system', id: 'expiry' }, 'expired', entity, 'pending_approval', 'expired');
      return;
    }
    if (decision === 'approve') {
      if (p.status === 'approved' || p.status === 'executing' || p.status === 'executed') {
        replayed = true;
        return;
      }
      if (!(await transition(tx, organizationId, id, 'approved', { decidedByUserId: userId, decidedAt: new Date(), decisionNote: note ?? null }))) throw new AppError('conflict', `An action that is ${p.status.replace(/_/g, ' ')} cannot be approved.`);
      await audit(tx, organizationId, user, 'approved', entity, p.status, 'approved', note ? { note } : {});
      await tx.outboxEvent.create({ data: { organizationId, topic: ACTION_TOPIC, payload: { proposalId: id } } });
      return;
    }
    if (decision === 'reject') {
      if (!(await transition(tx, organizationId, id, 'rejected', { decidedByUserId: userId, decidedAt: new Date(), decisionNote: note ?? null }))) throw new AppError('conflict', `An action that is ${p.status.replace(/_/g, ' ')} cannot be rejected.`);
      await audit(tx, organizationId, user, 'rejected', entity, p.status, 'rejected', note ? { note } : {});
      return;
    }
    if (decision === 'cancel') {
      if (!(await transition(tx, organizationId, id, 'cancelled', { decisionNote: note ?? null }))) throw new AppError('conflict', `An action that is ${p.status.replace(/_/g, ' ')} cannot be cancelled.`);
      await audit(tx, organizationId, user, 'cancelled', entity, p.status, 'cancelled', note ? { note } : {});
      return;
    }
    // retry: only a failed execution with attempts left, and only one queued execution at a time.
    if (p.status !== 'failed') throw new AppError('conflict', 'Only a failed action can be retried.');
    const execution = await tx.actionExecution.findUnique({ where: { proposalId: id }, select: { attempt: true } });
    if ((execution?.attempt ?? 0) >= MAX_EXECUTION_ATTEMPTS) throw new AppError('conflict', `This action has already been tried ${MAX_EXECUTION_ATTEMPTS} times. Cancel it, or propose a new one.`, { attempts: execution?.attempt });
    const [pending] = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM outbox_events WHERE topic = ${ACTION_TOPIC} AND published_at IS NULL AND dead_lettered_at IS NULL AND payload->>'proposalId' = ${id} LIMIT 1`;
    if (pending) {
      // Already queued (an automatic retry, or an earlier click): run it now instead of adding another (R311).
      await tx.outboxEvent.update({ where: { id: pending.id }, data: { availableAt: new Date() } });
      replayed = true;
      return;
    }
    await audit(tx, organizationId, user, 'retry_requested', entity, 'failed', 'failed');
    await tx.outboxEvent.create({ data: { organizationId, topic: ACTION_TOPIC, payload: { proposalId: id } } });
  });
  const action = (await getAction(prisma, organizationId, id))!;
  if (action.status === 'expired' && decision === 'approve') throw new AppError('conflict', 'The approval deadline has passed; the action expired.', { status: 'expired' });
  return { action, replayed };
}

export interface ExecuteOptions {
  leaseMs?: number;
  /** Test hook: fail these attempts inside the executor. */
  fail?: (attempt: number) => boolean;
  /** Test hook: runs after each durable step; throwing WorkerCrash there leaves the rows as a dead worker would. */
  onStep?: (step: 'claimed' | 'before_commit' | 'committed') => void | Promise<void>;
}

/** Thrown by test hooks to stand in for a process that dies: no handler runs, nothing is cleaned up. */
export class WorkerCrash extends Error {}

/**
 * Executes an approved action once, against mock tables only.
 *
 * The claim (approved or failed → executing) is compare-and-set under a row lock, counts an attempt
 * and takes a lease. The result (ticket, executed, audit) commits in one transaction that first
 * checks the fencing token: same owner, same attempt, lease still running, still executing. A worker
 * that lost its lease therefore commits nothing, and the ticket is unique per proposal, so an
 * action is carried out at most once. A worker that dies leaves an expired lease for reconcileActions.
 */
export async function executeAction(prisma: PrismaClient, organizationId: string, proposalId: string, workerId: string, options: ExecuteOptions = {}): Promise<'executed' | 'failed' | 'skipped'> {
  const actor: Actor = { type: 'system', id: workerId };
  const entity = { type: 'action_proposal', id: proposalId };
  const leaseMs = options.leaseMs ?? DEFAULT_EXECUTION_LEASE_MS;
  // Unique per claim, so two claims by one process never share a token.
  const owner = `${workerId.slice(0, 90)}#${crypto.randomUUID()}`;
  const claim = await prisma.$transaction(async (tx) => {
    const p = await lockProposal(tx, organizationId, proposalId);
    if (!p || (p.status !== 'approved' && p.status !== 'failed')) return null;
    const previous = await tx.actionExecution.findUnique({ where: { proposalId } });
    if ((previous?.attempt ?? 0) >= MAX_EXECUTION_ATTEMPTS) return null;
    if (!(await transition(tx, organizationId, proposalId, 'executing'))) return null;
    const attempt = (previous?.attempt ?? 0) + 1;
    const lease = { status: 'running', attempt, leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + leaseMs) };
    await tx.actionExecution.upsert({ where: { proposalId }, create: { organizationId, proposalId, ...lease }, update: { ...lease, errorCode: null } });
    await audit(tx, organizationId, actor, 'execution_started', entity, p.status, 'executing', { attempt });
    return { attempt };
  });
  if (!claim) return 'skipped';
  const heartbeat = setInterval(() => {
    prisma.actionExecution.updateMany({ where: { proposalId, leaseOwner: owner, attempt: claim.attempt, leaseExpiresAt: { gt: new Date() } }, data: { leaseExpiresAt: new Date(Date.now() + leaseMs) } }).catch(() => undefined);
  }, Math.max(250, Math.floor(leaseMs / 3)));
  heartbeat.unref();
  /** Locks the proposal and checks that this claim still holds it. */
  const holds = async (tx: Prisma.TransactionClient) => {
    const p = await lockProposal(tx, organizationId, proposalId);
    if (p?.status !== 'executing') return false;
    return (await tx.actionExecution.count({ where: { proposalId, organizationId, status: 'running', leaseOwner: owner, attempt: claim.attempt, leaseExpiresAt: { gt: new Date() } } })) === 1;
  };
  try {
    await options.onStep?.('claimed');
    if (options.fail?.(claim.attempt)) throw new Error('simulated execution failure');
    const done = await prisma.$transaction(async (tx) => {
      if (!(await holds(tx))) return false;
      const p = await tx.actionProposal.findFirstOrThrow({ where: { id: proposalId, organizationId } });
      const payload = p.payload as Record<string, string>;
      const ticket = await tx.mockTicket.upsert({
        where: { proposalId },
        create: { organizationId, proposalId, kind: p.actionType, title: (payload.title ?? '').slice(0, 120), body: (payload.body ?? payload.recommendation ?? '').slice(0, 1_000), team: payload.team ?? 'Quality' },
        update: {},
      });
      await transition(tx, organizationId, proposalId, 'executed');
      await tx.actionExecution.update({ where: { proposalId }, data: { status: 'succeeded', result: { mockTicketId: ticket.id }, leaseOwner: null, leaseExpiresAt: null } });
      await audit(tx, organizationId, actor, 'executed', entity, 'executing', 'executed', { mockTicketId: ticket.id, attempt: claim.attempt });
      await options.onStep?.('before_commit');
      return true;
    });
    if (done) await options.onStep?.('committed');
    return done ? 'executed' : 'skipped';
  } catch (error) {
    if (error instanceof WorkerCrash) throw error;
    return await prisma.$transaction(async (tx) => {
      if (!(await holds(tx))) return 'skipped';
      await failExecution(tx, organizationId, proposalId, claim.attempt, actor, 'execution_failed', 'execution_failed');
      return 'failed';
    });
  } finally {
    clearInterval(heartbeat);
  }
}

/** executing → failed, with a queued retry while attempts are left. Caller holds the proposal lock. */
async function failExecution(tx: Prisma.TransactionClient, organizationId: string, proposalId: string, attempt: number, actor: Actor, action: 'execution_failed' | 'execution_lost', errorCode: string): Promise<void> {
  const last = attempt >= MAX_EXECUTION_ATTEMPTS;
  await transition(tx, organizationId, proposalId, 'failed');
  await tx.actionExecution.update({ where: { proposalId }, data: { status: 'failed', errorCode: last ? 'attempts_exhausted' : errorCode, leaseOwner: null, leaseExpiresAt: null } });
  await audit(tx, organizationId, actor, action, { type: 'action_proposal', id: proposalId }, 'executing', 'failed', { attempt, attemptsLeft: MAX_EXECUTION_ATTEMPTS - attempt });
  if (!last) await tx.outboxEvent.create({ data: { organizationId, topic: ACTION_TOPIC, payload: { proposalId }, availableAt: new Date(Date.now() + 1_000 * 2 ** attempt) } });
}

/**
 * Recovery for actions, run by every worker's reconcile loop:
 * - executing with an expired lease (its worker died): failed, and retried while attempts are left (R301);
 * - approved, or failed with attempts left, but with no queued message: announced again.
 * Every step re-checks under the row lock, so several workers can reconcile at once.
 */
export async function reconcileActions(prisma: PrismaClient, options: { staleAfterMs: number }): Promise<{ recovered: number; exhausted: number; reannounced: number }> {
  const out = { recovered: 0, exhausted: 0, reannounced: 0 };
  const cutoff = new Date(Date.now() - options.staleAfterMs);
  const lost = await prisma.$queryRaw<Array<{ id: string; organization_id: string }>>`
    SELECT p.id, p.organization_id FROM action_proposals p LEFT JOIN action_executions e ON e.proposal_id = p.id
    WHERE p.status = 'executing' AND (e.lease_expires_at < now() OR (e.lease_expires_at IS NULL AND COALESCE(e.updated_at, p.updated_at) < ${cutoff}))
    LIMIT 100`;
  for (const l of lost) {
    await prisma.$transaction(async (tx) => {
      const p = await lockProposal(tx, l.organization_id, l.id);
      if (p?.status !== 'executing') return;
      const e = await tx.actionExecution.findUnique({ where: { proposalId: l.id } });
      if (!e || (e.leaseExpiresAt ? e.leaseExpiresAt > new Date() : e.updatedAt >= cutoff)) return;
      await failExecution(tx, l.organization_id, l.id, e.attempt, { type: 'system', id: 'reconciler' }, 'execution_lost', 'worker_lost');
      if (e.attempt >= MAX_EXECUTION_ATTEMPTS) out.exhausted++;
      else out.recovered++;
    });
  }
  const silent = await prisma.$queryRaw<Array<{ id: string; organization_id: string }>>`
    SELECT p.id, p.organization_id FROM action_proposals p LEFT JOIN action_executions e ON e.proposal_id = p.id
    WHERE p.updated_at < ${cutoff} AND (p.status = 'approved' OR (p.status = 'failed' AND COALESCE(e.attempt, 0) < ${MAX_EXECUTION_ATTEMPTS}))
      AND NOT EXISTS (SELECT 1 FROM outbox_events o WHERE o.topic = ${ACTION_TOPIC} AND o.published_at IS NULL AND o.dead_lettered_at IS NULL AND o.payload->>'proposalId' = p.id::text)
    LIMIT 100`;
  for (const o of silent) {
    await prisma.$transaction(async (tx) => {
      // Touching the row under the same condition lets only one worker announce it per interval.
      const touched = await tx.$executeRaw`UPDATE action_proposals SET updated_at = now() WHERE id = ${o.id}::uuid AND status IN ('approved', 'failed') AND updated_at < ${cutoff}`;
      if (touched !== 1) return;
      await tx.outboxEvent.create({ data: { organizationId: o.organization_id, topic: ACTION_TOPIC, payload: { proposalId: o.id } } });
      out.reannounced++;
    });
  }
  return out;
}

/** Expires proposals whose approval deadline passed. */
export async function expireActions(prisma: PrismaClient, now = new Date()): Promise<number> {
  const due = await prisma.actionProposal.findMany({ where: { status: 'pending_approval', expiresAt: { lte: now } }, select: { id: true, organizationId: true }, take: 200 });
  let expired = 0;
  for (const d of due) {
    await prisma.$transaction(async (tx) => {
      const p = await lockProposal(tx, d.organizationId, d.id);
      if (!p || p.status !== 'pending_approval' || p.expires_at > now) return;
      await transition(tx, d.organizationId, d.id, 'expired');
      await audit(tx, d.organizationId, { type: 'system', id: 'expiry' }, 'expired', { type: 'action_proposal', id: d.id }, 'pending_approval', 'expired');
      expired++;
    });
  }
  return expired;
}

// --- reads ------------------------------------------------------------------------------------

function toProposal(p: Prisma.ActionProposalGetPayload<{ include: { execution: true } }>): ActionProposalDto {
  const v = p.validation as { passed: boolean; problems: string[] };
  const by = p.proposedBy as { agent: string; provider: string; model: string };
  return {
    id: p.id,
    insightId: p.insightId,
    actionType: p.actionType as ActionProposalDto['actionType'],
    payload: p.payload as Record<string, unknown>,
    rationale: p.rationale,
    status: p.status as ActionStatus,
    validation: { passed: v.passed, problems: v.problems },
    proposedBy: { agent: by.agent, provider: by.provider, model: by.model },
    expiresAt: p.expiresAt.toISOString(),
    decidedBy: p.decidedByUserId,
    decidedAt: p.decidedAt?.toISOString() ?? null,
    decisionNote: p.decisionNote,
    execution: p.execution ? { status: p.execution.status, attempt: p.execution.attempt, result: p.execution.result, errorCode: p.execution.errorCode } : null,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export async function listActions(prisma: PrismaClient, organizationId: string, status?: ActionStatus): Promise<ActionProposalDto[]> {
  const rows = await prisma.actionProposal.findMany({ where: { organizationId, ...(status ? { status } : {}) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100, include: { execution: true } });
  return rows.map(toProposal);
}

export async function getAction(prisma: PrismaClient, organizationId: string, id: string): Promise<ActionDetailDto | null> {
  const p = await prisma.actionProposal.findFirst({ where: { id, organizationId }, include: { execution: true, insight: true } });
  if (!p) return null;
  const events = await prisma.auditEvent.findMany({ where: { organizationId, entityId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  return {
    ...toProposal(p),
    insight: toInsight(p.insight),
    audit: events.map((e) => ({ id: e.id, actorType: e.actorType as 'user' | 'agent' | 'system', actorId: e.actorId, action: e.action, fromStatus: e.fromStatus, toStatus: e.toStatus, details: e.details, createdAt: e.createdAt.toISOString() })),
  };
}
