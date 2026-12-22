import { createHash } from 'node:crypto';
import { promptRegistry } from '@cie/agents';
import { AppError, ANALYSIS_LIMITS, type CreateAnalysisRunBody } from '@cie/contracts';
import type { Prisma, PrismaClient } from '@prisma/client';
import { isUniqueViolation } from '../client';
import { transitionRun } from '../transitions';
import { ANALYSIS_KIND, ANALYSIS_SCHEMA_VERSION, RunConfig, TASK_TOPIC, type Stage } from './config';
import { lockRun, withTxRetry } from './tx';

export interface TaskSpec {
  stage: Stage;
  key: string;
  input: Prisma.InputJsonValue;
  maxAttempts?: number;
}

/** Creates tasks and, in the same transaction, the outbox events that announce them. */
export async function enqueueTasks(tx: Prisma.TransactionClient, organizationId: string, runId: string, specs: TaskSpec[], availableAt?: Date, traceparent?: string | null): Promise<string[]> {
  if (specs.length === 0) return [];
  const rows = specs.map((s) => ({
    id: crypto.randomUUID(),
    organizationId,
    runId,
    stage: s.stage,
    idempotencyKey: `${runId}:${s.key}`,
    input: s.input,
    maxAttempts: s.maxAttempts ?? 3,
    schemaVersion: ANALYSIS_SCHEMA_VERSION,
  }));
  await tx.agentTask.createMany({ data: rows });
  await tx.outboxEvent.createMany({
    data: rows.map((r) => ({ organizationId, topic: TASK_TOPIC, payload: { taskId: r.id, runId, ...(traceparent ? { traceparent } : {}) }, ...(availableAt ? { availableAt } : {}) })),
  });
  return rows.map((r) => r.id);
}

export function extractionSpecs(conversationIds: string[], taxonomyVersionId: string): TaskSpec[] {
  const specs: TaskSpec[] = [];
  for (let i = 0; i < conversationIds.length; i += ANALYSIS_LIMITS.conversationsPerTask) {
    specs.push({
      stage: 'extract',
      key: `extract:${i / ANALYSIS_LIMITS.conversationsPerTask}`,
      input: { conversationIds: conversationIds.slice(i, i + ANALYSIS_LIMITS.conversationsPerTask), taxonomyVersionId },
    });
  }
  return specs;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

async function resolveScope(prisma: PrismaClient, organizationId: string, scope: CreateAnalysisRunBody['scope']): Promise<string[]> {
  const max = ANALYSIS_LIMITS.maxConversations;
  if ('conversationIds' in scope) {
    const unique = [...new Set(scope.conversationIds)];
    const found = await prisma.conversation.findMany({ where: { organizationId, id: { in: unique } }, select: { id: true, startedAt: true }, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }] });
    if (found.length !== unique.length) {
      // Same answer whether the IDs are unknown or belong to another organization.
      throw new AppError('validation_failed', `${unique.length - found.length} of the requested conversations were not found.`);
    }
    return found.map((c) => c.id);
  }
  if ('batchId' in scope) {
    const batch = await prisma.ingestionBatch.findFirst({ where: { id: scope.batchId, organizationId }, select: { id: true } });
    if (!batch) throw new AppError('not_found', 'Batch not found.');
    const rows = await prisma.conversation.findMany({ where: { organizationId, batchId: scope.batchId }, select: { id: true }, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], take: max + 1 });
    if (rows.length > max) throw new AppError('validation_failed', `A run can analyse at most ${max} conversations; this batch has more. Use a list of conversation IDs.`);
    return rows.map((c) => c.id);
  }
  const rows = await prisma.conversation.findMany({ where: { organizationId }, select: { id: true, startedAt: true }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take: scope.latest });
  return rows.reverse().map((c) => c.id);
}

export interface CreateRunInput {
  organizationId: string;
  userId: string;
  idempotencyKey: string;
  body: CreateAnalysisRunBody;
  provider: RunConfig['provider'];
  model: string;
  /** W3C traceparent of the request that created the run, carried to the worker through the outbox. */
  traceparent?: string | null;
}

/**
 * Creates a queued run and its first tasks atomically. The same Idempotency-Key with the same
 * request returns the original run; with a different request it is refused.
 */
export async function createAnalysisRun(prisma: PrismaClient, input: CreateRunInput): Promise<{ runId: string; replayed: boolean }> {
  const { organizationId, idempotencyKey, body } = input;
  const requestHash = createHash('sha256').update(canonical({ body, provider: input.provider, model: input.model })).digest('hex');
  const existing = await prisma.agentRun.findUnique({ where: { organizationId_idempotencyKey: { organizationId, idempotencyKey } }, select: { id: true, config: true } });
  if (existing) return replayOrConflict(existing, requestHash);

  if (body.taxonomyVersionId) {
    const taxonomy = await prisma.taxonomyVersion.findFirst({ where: { id: body.taxonomyVersionId, organizationId }, select: { status: true } });
    if (!taxonomy) throw new AppError('not_found', 'Taxonomy not found.');
    if (taxonomy.status !== 'active') throw new AppError('conflict', 'That taxonomy has been retired.');
  }
  const conversationIds = await resolveScope(prisma, organizationId, body.scope);
  if (conversationIds.length === 0) throw new AppError('validation_failed', 'There are no conversations to analyse in that scope.');
  const config: RunConfig = {
    requestHash,
    conversationIds,
    taxonomyVersionId: body.taxonomyVersionId ?? null,
    options: body.options,
    budget: body.budget,
    provider: input.provider,
    model: input.model,
    prompts: promptRegistry()
      .filter((p) => ['discovery', 'extraction', 'critic'].includes(p.agent))
      .map(({ agent, version, sha256 }) => ({ agent, version, sha256 })),
  };
  try {
    return await withTxRetry(prisma, async (tx) => {
      const run = await tx.agentRun.create({
        data: { organizationId, createdByUserId: input.userId, kind: ANALYSIS_KIND, idempotencyKey, config, schemaVersion: ANALYSIS_SCHEMA_VERSION },
        select: { id: true },
      });
      const specs: TaskSpec[] = body.taxonomyVersionId ? extractionSpecs(conversationIds, body.taxonomyVersionId) : [{ stage: 'discover', key: 'discover', input: {} }];
      await enqueueTasks(tx, organizationId, run.id, specs, undefined, input.traceparent);
      return { runId: run.id, replayed: false };
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Another request with this key won the race.
    const winner = await prisma.agentRun.findUnique({ where: { organizationId_idempotencyKey: { organizationId, idempotencyKey } }, select: { id: true, config: true } });
    if (!winner) throw error;
    return replayOrConflict(winner, requestHash);
  }
}

function replayOrConflict(run: { id: string; config: Prisma.JsonValue }, requestHash: string): { runId: string; replayed: true } {
  const parsed = RunConfig.safeParse(run.config);
  if (!parsed.success || parsed.data.requestHash !== requestHash) {
    throw new AppError('idempotency_key_reused', 'This Idempotency-Key was already used for a different analysis request.', { runId: run.id });
  }
  return { runId: run.id, replayed: true };
}

/**
 * Stops a run: it becomes cancelled at once and its pending tasks are cancelled. A task that is
 * running finishes its model calls but its results are discarded (its commit checks the run).
 * Results of tasks that already completed are kept.
 */
export async function cancelAnalysisRun(prisma: PrismaClient, organizationId: string, runId: string): Promise<'cancelled' | 'already_finished' | 'not_found'> {
  return withTxRetry(prisma, async (tx) => {
    const run = await lockRun(tx, organizationId, runId);
    if (!run) return 'not_found';
    if (run.status !== 'queued' && run.status !== 'running') return 'already_finished';
    const now = new Date();
    await transitionRun(tx, { id: runId, organizationId }, 'cancelled', { finishedAt: now, cancelRequestedAt: now, errorCode: 'cancelled', errorMessage: 'Cancelled by a user.' });
    await tx.agentTask.updateMany({ where: { organizationId, runId, status: { in: ['pending', 'leased'] } }, data: { status: 'cancelled', finishedAt: now, leaseOwner: null, leaseExpiresAt: null } });
    return 'cancelled';
  });
}

/** Puts a dead-lettered task back in the queue. Only while its run is still running. */
export async function replayTask(prisma: PrismaClient, organizationId: string, taskId: string): Promise<'replayed' | 'not_found' | 'not_dead_lettered' | 'run_finished'> {
  const task = await prisma.agentTask.findFirst({ where: { id: taskId, organizationId }, select: { runId: true } });
  if (!task) return 'not_found';
  return withTxRetry(prisma, async (tx) => {
    const run = await lockRun(tx, organizationId, task.runId);
    if (!run || run.status !== 'running') return 'run_finished';
    const moved = await tx.agentTask.updateMany({ where: { id: taskId, organizationId, status: 'dead_lettered' }, data: { status: 'pending', attempt: 0, errorClass: null, errorCode: null, errorMessage: null } });
    if (moved.count !== 1) return 'not_dead_lettered';
    await tx.outboxEvent.create({ data: { organizationId, topic: TASK_TOPIC, payload: { taskId, runId: task.runId } } });
    return 'replayed';
  });
}
