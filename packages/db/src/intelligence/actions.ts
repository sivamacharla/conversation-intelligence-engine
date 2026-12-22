import { actionPlannerAgent, looksLikeInjection, runAgent, suspectedInjectionSegmentIds, type PlannerInsight } from '@cie/agents';
import { actionProposalMachine, AppError, type ActionDetailDto, type ActionProposalDto, type ActionStatus, type InsightDto, type IntelligenceQuery } from '@cie/contracts';
import type { LlmProvider } from '@cie/providers';
import type { Prisma, PrismaClient } from '@prisma/client';
import { isUniqueViolation } from '../client';
import { intelligenceOverview, readOnly } from './analytics';

export const ACTION_TOPIC = 'action.execute';
export const DEFAULT_APPROVAL_TTL_MS = 72 * 3_600_000;
export const MAX_EXECUTION_ATTEMPTS = 3;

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
 * whose verified unresolved rate is significantly above the rest. Each carries its numbers and up
 * to three verified quotes. Re-running for the same window does not duplicate insights.
 */
export async function generateInsights(prisma: PrismaClient, organizationId: string, userId: string, query: IntelligenceQuery): Promise<InsightDto[]> {
  const o = await intelligenceOverview(prisma, organizationId, query);
  const window = { from: o.query.from, to: o.query.to, minSupport: o.query.minSupport };
  const candidates: Array<{ kind: 'topic_rising' | 'high_unresolved_rate'; key: string; title: string; description: string; basis: Prisma.InputJsonValue; topic?: string; group?: string; dimension?: 'product' | 'region' }> = [];
  for (const t of o.topics.filter((x) => x.trend === 'rising' && x.key !== 'unclassified')) {
    candidates.push({
      kind: 'topic_rising',
      key: `topic_rising:${t.key}`,
      title: `Rising: ${t.label}`,
      description: `${t.label} went from ${t.previous.count} of ${t.previous.share.denominator} to ${t.current.count} of ${t.current.share.denominator} analysed conversations between the two windows (significant at 95%).`,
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
    const evidence = await insightEvidence(prisma, organizationId, o.query.taxonomyVersionId, c);
    const dedupeKey = `${c.key}:${o.query.from}:${o.query.to}:${o.query.taxonomyVersionId}`.slice(0, 200);
    try {
      await prisma.insight.create({
        data: { organizationId, taxonomyVersionId: o.query.taxonomyVersionId, kind: c.kind, title: c.title.slice(0, 200), description: c.description.slice(0, 1_000), status: 'confirmed', basis: c.basis, evidence, dedupeKey, createdByUserId: userId },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    const row = await prisma.insight.findUniqueOrThrow({ where: { organizationId_dedupeKey: { organizationId, dedupeKey } } });
    out.push(toInsight(row));
  }
  return out;
}

async function insightEvidence(prisma: PrismaClient, organizationId: string, taxonomyVersionId: string, c: { topic?: string; group?: string; dimension?: 'product' | 'region' }) {
  return readOnly(prisma, 5_000, (tx) =>
    tx.$queryRaw<Array<{ conversationId: string; externalId: string; segmentId: string; quote: string }>>`
      SELECT DISTINCT ON (es.conversation_id) es.conversation_id AS "conversationId", c.external_id AS "externalId", es.segment_id AS "segmentId", es.quote
      FROM evidence_spans es
      JOIN extractions e ON e.id = es.extraction_id AND e.organization_id = ${organizationId}::uuid AND e.taxonomy_version_id = ${taxonomyVersionId}::uuid
      JOIN conversations c ON c.id = es.conversation_id AND c.organization_id = ${organizationId}::uuid
      LEFT JOIN topic_assignments ta ON ta.extraction_id = e.id AND ta.rank = 0
      LEFT JOIN topics t ON t.id = ta.topic_id
      WHERE es.organization_id = ${organizationId}::uuid
        AND (${c.topic ?? null}::text IS NULL OR (es.field = 'topic' AND t.key = ${c.topic ?? null}::text AND ta.review = 'accepted'))
        AND (${c.group ?? null}::text IS NULL OR (es.field = 'resolution' AND e.fields->'resolution'->>'value' = 'unresolved' AND e.fields->'resolution'->>'review' = 'accepted'
             AND ((${c.dimension ?? null}::text = 'product' AND c.product = ${c.group ?? null}::text) OR (${c.dimension ?? null}::text = 'region' AND c.region = ${c.group ?? null}::text))))
      ORDER BY es.conversation_id
      LIMIT 3`,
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
export async function decideAction(prisma: PrismaClient, organizationId: string, userId: string, id: string, decision: Decision, note?: string): Promise<{ action: ActionDetailDto; replayed: boolean }> {
  const user: Actor = { type: 'user', id: userId };
  const entity = { type: 'action_proposal', id };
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
    // retry: only a failed execution, and only by queueing it again (the worker re-runs it idempotently).
    if (p.status !== 'failed') throw new AppError('conflict', 'Only a failed action can be retried.');
    await audit(tx, organizationId, user, 'retry_requested', entity, 'failed', 'failed');
    await tx.outboxEvent.create({ data: { organizationId, topic: ACTION_TOPIC, payload: { proposalId: id } } });
  });
  const action = (await getAction(prisma, organizationId, id))!;
  if (action.status === 'expired' && decision === 'approve') throw new AppError('conflict', 'The approval deadline has passed; the action expired.', { status: 'expired' });
  return { action, replayed };
}

/**
 * Executes an approved action once. The claim (approved or failed → executing) is compare-and-set,
 * so a replayed or duplicate queue message does nothing; the mock ticket is unique per proposal, so
 * even a crash between creating it and marking the action executed cannot create a second one.
 */
export async function executeAction(prisma: PrismaClient, organizationId: string, proposalId: string, workerId: string, options: { fail?: (attempt: number) => boolean } = {}): Promise<'executed' | 'failed' | 'skipped'> {
  const actor: Actor = { type: 'system', id: workerId };
  const entity = { type: 'action_proposal', id: proposalId };
  const claim = await prisma.$transaction(async (tx) => {
    const p = await lockProposal(tx, organizationId, proposalId);
    if (!p || (p.status !== 'approved' && p.status !== 'failed')) return null;
    const execution = await tx.actionExecution.findUnique({ where: { proposalId } });
    if ((execution?.attempt ?? 0) >= MAX_EXECUTION_ATTEMPTS && p.status === 'failed') return null;
    await transition(tx, organizationId, proposalId, 'executing');
    const attempt = (execution?.attempt ?? 0) + 1;
    await tx.actionExecution.upsert({ where: { proposalId }, create: { organizationId, proposalId, status: 'running', attempt }, update: { status: 'running', attempt, errorCode: null } });
    await audit(tx, organizationId, actor, 'execution_started', entity, p.status, 'executing', { attempt });
    return { attempt };
  });
  if (!claim) return 'skipped';
  try {
    if (options.fail?.(claim.attempt)) throw new Error('simulated execution failure');
    await prisma.$transaction(async (tx) => {
      const p = await tx.actionProposal.findFirstOrThrow({ where: { id: proposalId, organizationId } });
      const payload = p.payload as Record<string, string>;
      const ticket = await tx.mockTicket.upsert({
        where: { proposalId },
        create: { organizationId, proposalId, kind: p.actionType, title: (payload.title ?? '').slice(0, 120), body: (payload.body ?? payload.recommendation ?? '').slice(0, 1_000), team: payload.team ?? 'Quality' },
        update: {},
      });
      await transition(tx, organizationId, proposalId, 'executed');
      await tx.actionExecution.update({ where: { proposalId }, data: { status: 'succeeded', result: { mockTicketId: ticket.id } } });
      await audit(tx, organizationId, actor, 'executed', entity, 'executing', 'executed', { mockTicketId: ticket.id, attempt: claim.attempt });
    });
    return 'executed';
  } catch {
    await prisma.$transaction(async (tx) => {
      await transition(tx, organizationId, proposalId, 'failed');
      await tx.actionExecution.update({ where: { proposalId }, data: { status: 'failed', errorCode: 'execution_failed' } });
      await audit(tx, organizationId, actor, 'execution_failed', entity, 'executing', 'failed', { attempt: claim.attempt });
      if (claim.attempt < MAX_EXECUTION_ATTEMPTS) {
        await tx.outboxEvent.create({ data: { organizationId, topic: ACTION_TOPIC, payload: { proposalId }, availableAt: new Date(Date.now() + 1_000 * 2 ** claim.attempt) } });
      }
    });
    return 'failed';
  }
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
