import { aggregate, EXTRACTION_VERSION, UNKNOWN_TOPIC, type AggregateRecord, type ConversationMeta, type ConversationView, type DiscoveryOutcome, type ExtractionRecord } from '@cie/agents';
import { assertBudget, chargeFor, costOf, ProviderError, type BudgetGate, type LlmCallRecord, type PriceTable, reservationSize } from '@cie/providers';
import type { Prisma, PrismaClient } from '@prisma/client';
import { lockConversations } from '../deletion';
import { transitionRun } from '../transitions';
import { RunConfig, TASK_TOPIC, type Stage } from './config';
import { enqueueTasks, extractionSpecs, type TaskSpec } from './runs';
import { lockRun, withTxRetry } from './tx';

export interface ClaimedTask {
  id: string;
  organizationId: string;
  runId: string;
  stage: Stage;
  attempt: number;
  maxAttempts: number;
  input: Prisma.JsonValue;
  config: RunConfig;
}

export class LeaseLostError extends Error {
  constructor() {
    super('The task lease was lost; another worker owns it now.');
    this.name = 'LeaseLostError';
  }
}

export class RunNotActiveError extends Error {
  constructor(readonly status: string) {
    super(`The run is ${status}.`);
    this.name = 'RunNotActiveError';
  }
}

/**
 * Claims a pending task with compare-and-set (pending -> leased -> running), so a duplicate queue
 * delivery or a second worker gets null. Moves the run from queued to running on its first claim.
 */
export async function claimTask(
  prisma: PrismaClient,
  args: { organizationId: string; taskId: string; workerId: string; leaseMs: number },
): Promise<ClaimedTask | null> {
  const { organizationId, taskId, workerId, leaseMs } = args;
  const task = await prisma.agentTask.findFirst({ where: { id: taskId, organizationId }, select: { runId: true, status: true } });
  if (!task || task.status !== 'pending') return null;
  return withTxRetry(prisma, async (tx) => {
    const run = await lockRun(tx, organizationId, task.runId);
    if (!run) return null;
    if (run.status !== 'queued' && run.status !== 'running') {
      await tx.agentTask.updateMany({ where: { id: taskId, organizationId, status: 'pending' }, data: { status: 'cancelled', finishedAt: new Date() } });
      return null;
    }
    const leased = await tx.agentTask.updateMany({ where: { id: taskId, organizationId, status: 'pending' }, data: { status: 'leased', leaseOwner: workerId, leaseExpiresAt: new Date(Date.now() + leaseMs) } });
    if (leased.count !== 1) return null;
    const now = new Date();
    await tx.agentTask.updateMany({ where: { id: taskId, organizationId, status: 'leased', leaseOwner: workerId }, data: { status: 'running', attempt: { increment: 1 }, startedAt: now } });
    if (run.status === 'queued') await transitionRun(tx, { id: task.runId, organizationId }, 'running', { startedAt: now });
    const row = await tx.agentTask.findFirstOrThrow({ where: { id: taskId, organizationId }, include: { run: { select: { config: true } } } });
    return {
      id: row.id,
      organizationId,
      runId: row.runId,
      stage: row.stage as Stage,
      attempt: row.attempt,
      maxAttempts: row.maxAttempts,
      input: row.input,
      config: RunConfig.parse(row.run.config),
    };
  });
}

/** Extends the lease. False means stop: the lease was taken over, or the run is no longer running. */
export async function heartbeatTask(prisma: PrismaClient, task: ClaimedTask, workerId: string, leaseMs: number): Promise<boolean> {
  const [updated, run] = await Promise.all([
    // An expired lease is not renewed even if nobody has taken it yet: the reconciler may be about to (fail closed).
    prisma.agentTask.updateMany({ where: { id: task.id, organizationId: task.organizationId, status: 'running', leaseOwner: workerId, leaseExpiresAt: { gt: new Date() } }, data: { leaseExpiresAt: new Date(Date.now() + leaseMs) } }),
    prisma.agentRun.findFirst({ where: { id: task.runId, organizationId: task.organizationId }, select: { status: true } }),
  ]);
  return updated.count === 1 && run?.status === 'running';
}

/**
 * Commits a finished task: locks the run, fences on the lease (a worker whose lease was taken over
 * commits nothing), writes the stage's results, queues follow-up tasks and finishes the run when
 * nothing is left, all in one transaction.
 */
export async function completeTask(
  prisma: PrismaClient,
  task: ClaimedTask,
  workerId: string,
  write: (tx: Prisma.TransactionClient) => Promise<{ output: Prisma.InputJsonValue; next?: TaskSpec[] }>,
): Promise<void> {
  await withTxRetry(prisma, async (tx) => {
    const run = await lockRun(tx, task.organizationId, task.runId);
    const owned = await tx.agentTask.findFirst({ where: { id: task.id, organizationId: task.organizationId, status: 'running', leaseOwner: workerId, leaseExpiresAt: { gt: new Date() } }, select: { id: true } });
    if (!owned) throw new LeaseLostError();
    if (!run || run.status !== 'running') throw new RunNotActiveError(run?.status ?? 'missing');
    const { output, next } = await write(tx);
    await tx.agentTask.updateMany({
      where: { id: task.id, organizationId: task.organizationId, status: 'running', leaseOwner: workerId },
      data: { status: 'succeeded', output, finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null },
    });
    if (next?.length) await enqueueTasks(tx, task.organizationId, task.runId, next);
    await finalizeIfDone(tx, task.organizationId, task.runId);
  });
}

/**
 * Writes partial results while the task keeps running (for example, the conversations that
 * succeeded before a retryable failure). Same lock order and lease fence as completeTask.
 */
export async function writeUnderLease<T>(prisma: PrismaClient, task: ClaimedTask, workerId: string, write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return withTxRetry(prisma, async (tx) => {
    const run = await lockRun(tx, task.organizationId, task.runId);
    const owned = await tx.agentTask.findFirst({ where: { id: task.id, organizationId: task.organizationId, status: 'running', leaseOwner: workerId, leaseExpiresAt: { gt: new Date() } }, select: { id: true } });
    if (!owned) throw new LeaseLostError();
    if (!run || run.status !== 'running') throw new RunNotActiveError(run?.status ?? 'missing');
    return write(tx);
  });
}

/** Marks a running task cancelled because its run stopped. Its results were never written. */
export async function abandonTask(prisma: PrismaClient, task: ClaimedTask, workerId: string): Promise<boolean> {
  const moved = await prisma.agentTask.updateMany({
    where: { id: task.id, organizationId: task.organizationId, status: 'running', leaseOwner: workerId },
    data: { status: 'cancelled', finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null },
  });
  return moved.count === 1;
}

export interface TaskFailure {
  retryable: boolean;
  code: string;
  /** A fixed, safe description. Never provider or transcript text. */
  message: string;
  output?: Prisma.InputJsonValue;
}

/** Retry delay after attempt n: 2 s, 8 s, 32 s ... capped at 5 minutes. */
export function retryDelayMs(attempt: number): number {
  return Math.min(300_000, 2_000 * 4 ** Math.max(0, attempt - 1));
}

async function failLocked(
  tx: Prisma.TransactionClient,
  task: { id: string; organizationId: string; runId: string; attempt: number; maxAttempts: number },
  where: Prisma.AgentTaskWhereInput,
  failure: TaskFailure,
): Promise<'retried' | 'dead_lettered' | 'failed' | 'lost'> {
  const errorClass = failure.retryable ? 'retryable' : 'permanent';
  const base = { errorClass, errorCode: failure.code.slice(0, 64), errorMessage: failure.message.slice(0, 500), leaseOwner: null, leaseExpiresAt: null, ...(failure.output !== undefined ? { output: failure.output } : {}) };
  if (!failure.retryable) {
    const moved = await tx.agentTask.updateMany({ where: { ...where, id: task.id, organizationId: task.organizationId }, data: { ...base, status: 'failed_permanent', finishedAt: new Date() } });
    if (moved.count !== 1) return 'lost';
    await finalizeIfDone(tx, task.organizationId, task.runId);
    return 'failed';
  }
  const moved = await tx.agentTask.updateMany({ where: { ...where, id: task.id, organizationId: task.organizationId }, data: { ...base, status: 'failed_retryable' } });
  if (moved.count !== 1) return 'lost';
  if (task.attempt < task.maxAttempts) {
    await tx.agentTask.updateMany({ where: { id: task.id, organizationId: task.organizationId, status: 'failed_retryable' }, data: { status: 'pending' } });
    await tx.outboxEvent.create({ data: { organizationId: task.organizationId, topic: TASK_TOPIC, payload: { taskId: task.id, runId: task.runId }, availableAt: new Date(Date.now() + retryDelayMs(task.attempt)) } });
    return 'retried';
  }
  await tx.agentTask.updateMany({ where: { id: task.id, organizationId: task.organizationId, status: 'failed_retryable' }, data: { status: 'dead_lettered', finishedAt: new Date() } });
  await finalizeIfDone(tx, task.organizationId, task.runId);
  return 'dead_lettered';
}

/** Records a failure: retryable ones go back to pending with a delay until attempts run out, then to the dead-letter state. */
export async function failTask(prisma: PrismaClient, task: ClaimedTask, workerId: string, failure: TaskFailure): Promise<'retried' | 'dead_lettered' | 'failed' | 'lost' | 'cancelled'> {
  return withTxRetry(prisma, async (tx) => {
    const run = await lockRun(tx, task.organizationId, task.runId);
    if (!run || run.status !== 'running') {
      await tx.agentTask.updateMany({ where: { id: task.id, organizationId: task.organizationId, status: 'running', leaseOwner: workerId }, data: { status: 'cancelled', finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null } });
      return 'cancelled';
    }
    return failLocked(tx, task, { status: 'running', leaseOwner: workerId }, failure);
  });
}

const OPEN_TASK_STATUSES = ['pending', 'leased', 'running', 'failed_retryable'] as const;

/** Finishes the run when no task can still make progress. Caller holds the run lock. */
export async function finalizeIfDone(tx: Prisma.TransactionClient, organizationId: string, runId: string): Promise<boolean> {
  const open = await tx.agentTask.count({ where: { organizationId, runId, status: { in: [...OPEN_TASK_STATUSES] } } });
  if (open > 0) return false;
  const run = await tx.agentRun.findFirst({ where: { id: runId, organizationId }, select: { status: true, config: true } });
  if (!run || run.status !== 'running') return false;
  const config = RunConfig.parse(run.config);
  const tasks = await tx.agentTask.findMany({ where: { organizationId, runId }, select: { status: true, stage: true, output: true } });
  const bad = tasks.filter((t) => t.status === 'failed_permanent' || t.status === 'dead_lettered');
  const taxonomy = config.taxonomyVersionId
    ? await tx.taxonomyVersion.findFirst({ where: { id: config.taxonomyVersionId, organizationId }, include: { topics: true } })
    : await tx.taxonomyVersion.findFirst({ where: { runId, organizationId }, include: { topics: true } });
  const extractions = await tx.extraction.findMany({
    where: { organizationId, runId },
    select: { conversationId: true, status: true, fields: true, assignments: { where: { rank: 0 }, select: { topic: { select: { key: true } }, confidence: true } } },
  });
  const meta = await tx.conversation.findMany({ where: { organizationId, id: { in: config.conversationIds } }, select: { id: true, startedAt: true, product: true, region: true } });
  const records = extractions.map((e) => ({
    conversationId: e.conversationId,
    status: e.status,
    topics: e.assignments.map((a) => ({ key: a.topic.key, confidence: a.confidence })),
    fields: e.fields as unknown as AggregateRecord['fields'],
  }));
  const conversationMeta: ConversationMeta[] = meta.map((m) => ({ conversationId: m.id, startedAt: m.startedAt.toISOString(), product: m.product, region: m.region }));
  const summary = {
    ...aggregate(records, conversationMeta, taxonomy?.topics.map((t) => ({ key: t.key, label: t.label, description: t.description })) ?? [], { population: meta.length }),
    failed: meta.length - extractions.length,
    // Deleted since the run was created: no longer part of the question, and not a failure (P401).
    deleted: config.conversationIds.length - meta.length,
  };
  const ok = bad.length === 0 && summary.failed === 0;
  await transitionRun(tx, { id: runId, organizationId }, ok ? 'succeeded' : 'failed', {
    summary: summary as unknown as Prisma.InputJsonValue,
    finishedAt: new Date(),
    ...(ok ? {} : { errorCode: 'tasks_failed', errorMessage: `${bad.length} of ${tasks.length} tasks failed; ${summary.failed} of ${meta.length} conversations have no extraction.` }),
  });
  return true;
}

/**
 * Recovery sweep: expired leases go back to pending (or dead-letter when out of attempts), and
 * pending tasks whose queue message may have been lost (no unpublished outbox event, untouched for
 * `orphanAfterMs`) are announced again. Duplicate messages are harmless: claims are compare-and-set.
 */
export async function reconcileAnalysis(prisma: PrismaClient, options: { orphanAfterMs?: number; limit?: number } = {}): Promise<{ expired: number; reannounced: number }> {
  const now = new Date();
  const limit = options.limit ?? 100;
  const stale = await prisma.agentTask.findMany({
    where: { status: { in: ['leased', 'running'] }, leaseExpiresAt: { lt: now } },
    select: { id: true, organizationId: true, runId: true, attempt: true, maxAttempts: true, status: true, leaseExpiresAt: true },
    take: limit,
  });
  let expired = 0;
  for (const t of stale) {
    const result = await withTxRetry(prisma, async (tx) => {
      const run = await lockRun(tx, t.organizationId, t.runId);
      if (!run) return 'lost';
      if (run.status !== 'running' && run.status !== 'queued') {
        await tx.agentTask.updateMany({ where: { id: t.id, status: t.status, leaseExpiresAt: { lt: now } }, data: { status: 'cancelled', finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null } });
        return 'cancelled';
      }
      if (t.status === 'leased') {
        const moved = await tx.agentTask.updateMany({ where: { id: t.id, status: 'leased', leaseExpiresAt: { lt: now } }, data: { status: 'pending', leaseOwner: null, leaseExpiresAt: null } });
        if (moved.count === 1) await tx.outboxEvent.create({ data: { organizationId: t.organizationId, topic: TASK_TOPIC, payload: { taskId: t.id, runId: t.runId } } });
        return moved.count === 1 ? 'retried' : 'lost';
      }
      return failLocked(tx, t, { status: 'running', leaseExpiresAt: { lt: now } }, { retryable: true, code: 'lease_expired', message: 'The worker stopped renewing its lease.' });
    });
    if (result !== 'lost') expired++;
  }
  const orphanBefore = new Date(now.getTime() - (options.orphanAfterMs ?? 120_000));
  const orphans = await prisma.$queryRaw<Array<{ id: string; organization_id: string; run_id: string }>>`
    SELECT t.id, t.organization_id, t.run_id FROM agent_tasks t
    WHERE t.status = 'pending' AND t.updated_at < ${orphanBefore}
      AND NOT EXISTS (SELECT 1 FROM outbox_events o WHERE o.published_at IS NULL AND o.payload->>'taskId' = t.id::text)
    LIMIT ${limit}`;
  for (const o of orphans) {
    await prisma.$transaction([
      prisma.agentTask.updateMany({ where: { id: o.id, status: 'pending' }, data: { updatedAt: now } }),
      prisma.outboxEvent.create({ data: { organizationId: o.organization_id, topic: TASK_TOPIC, payload: { taskId: o.id, runId: o.run_id } } }),
    ]);
  }
  return { expired, reannounced: orphans.length };
}

/**
 * A run's budget, shared by every worker. Each call atomically holds one request and its worst case
 * (estimated input plus output allowance, and their cost when priced) and is refused if that would
 * pass a limit or if the run is no longer running (a cancelled run reserves nothing more). The hold
 * is corrected to the charged usage once (see chargeFor in @cie/providers); settling twice changes
 * nothing (E04). A cost limit without a price for the model refuses every call (fail closed).
 */
export function dbBudgetGate(
  prisma: PrismaClient,
  run: { organizationId: string; runId: string; maxRequests: number; maxTokens: number; maxCostUsd?: number; prices?: PriceTable },
): BudgetGate {
  const prices = run.prices ?? {};
  const micros = (usd: number | null) => (usd === null ? 0 : Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(usd * 1_000_000)));
  const limits = assertBudget({ maxRequests: run.maxRequests, maxInputTokens: run.maxTokens, maxOutputTokens: run.maxTokens, maxCostUsd: run.maxCostUsd });
  const maxCostMicros = limits.maxCostUsd === undefined ? null : Math.floor(limits.maxCostUsd * 1_000_000);
  return {
    async hold(model, estimatedInput, maxOutput) {
      const worst = reservationSize(estimatedInput, maxOutput);
      const held = worst.inputTokens + worst.outputTokens;
      const worstCost = costOf(prices, model, worst);
      if (maxCostMicros !== null && worstCost === null) throw new ProviderError('budget_exceeded', { issues: ['no price configured for the model'] });
      const heldCost = micros(worstCost);
      const updated = await prisma.$executeRaw`
        UPDATE agent_runs SET llm_requests = llm_requests + 1, llm_tokens = llm_tokens + ${held}, llm_cost_micros = llm_cost_micros + ${heldCost}
        WHERE id = ${run.runId}::uuid AND organization_id = ${run.organizationId}::uuid AND status = 'running'
          AND llm_requests + 1 <= ${limits.maxRequests} AND llm_tokens + ${held} <= ${limits.maxInputTokens}
          AND (${maxCostMicros}::bigint IS NULL OR llm_cost_micros + ${heldCost} <= ${maxCostMicros}::bigint)`;
      if (updated !== 1) {
        const current = await prisma.agentRun.findFirst({ where: { id: run.runId, organizationId: run.organizationId }, select: { status: true } });
        throw new ProviderError(current?.status === 'running' ? 'budget_exceeded' : 'aborted');
      }
      let settled = false;
      return {
        async settle(settledModel, usage, failure) {
          if (settled) return;
          settled = true;
          const charged = chargeFor(usage, failure, worst);
          const tokens = charged.inputTokens + charged.outputTokens;
          const cost = micros(costOf(prices, settledModel, charged));
          // A correction that cannot be written leaves the worst case in place, which is safe. Failing
          // here would throw away an answer that was paid for, and the retry would pay again.
          await prisma.$executeRaw`
            UPDATE agent_runs SET llm_tokens = GREATEST(0, llm_tokens - ${held} + ${tokens}), llm_cost_micros = GREATEST(0, llm_cost_micros - ${heldCost} + ${cost})
            WHERE id = ${run.runId}::uuid AND organization_id = ${run.organizationId}::uuid`.catch(() => undefined);
        },
        async release() {
          if (settled) return;
          settled = true;
          await prisma.$executeRaw`
            UPDATE agent_runs SET llm_requests = GREATEST(0, llm_requests - 1), llm_tokens = GREATEST(0, llm_tokens - ${held}), llm_cost_micros = GREATEST(0, llm_cost_micros - ${heldCost})
            WHERE id = ${run.runId}::uuid AND organization_id = ${run.organizationId}::uuid`;
        },
      };
    },
  };
}

/**
 * Collects provider-call metadata during a task and writes it in one insert. Telemetry never fails
 * the task (that would redo paid work): a failed write is retried, and what still cannot be written
 * is counted and reported instead of silently dropped. Budget counters are separate and exact.
 */
/** Buffers call records and writes them to the ledger; `runId`/`id` are null for calls outside analysis runs. */
export function llmCallRecorder(prisma: PrismaClient, task: { organizationId: string; runId: string | null; id: string | null }, options: { prices?: PriceTable; attempts?: number; onLost?: (count: number) => void } = {}) {
  const pending: LlmCallRecord[] = [];
  let lost = 0;
  return {
    record: (r: LlmCallRecord) => void pending.push(r),
    get lost() {
      return lost;
    },
    async flush(): Promise<{ written: number; lost: number }> {
      const rows = pending.splice(0);
      if (rows.length === 0) return { written: 0, lost: 0 };
      const data = rows.map((r) => {
        const cost = costOf(options.prices ?? {}, r.model, r);
        return {
          organizationId: task.organizationId,
          runId: task.runId,
          taskId: task.id,
          purpose: r.purpose.slice(0, 64),
          provider: r.provider,
          model: r.model.slice(0, 128),
          status: r.status,
          errorKind: r.errorKind,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          estimatedUsage: r.estimatedUsage,
          latencyMs: r.latencyMs,
          costMicros: cost === null ? null : BigInt(Math.ceil(cost * 1_000_000)),
        };
      });
      const attempts = Math.max(1, options.attempts ?? 3);
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          await prisma.llmCall.createMany({ data });
          return { written: rows.length, lost: 0 };
        } catch {
          if (attempt < attempts) await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
        }
      }
      lost += rows.length;
      options.onLost?.(rows.length);
      return { written: 0, lost: rows.length };
    },
  };
}

/** Loads conversations as agents see them. Always scoped to the task's organization. */
export async function loadConversationViews(prisma: PrismaClient, organizationId: string, ids: string[]): Promise<ConversationView[]> {
  const rows = await prisma.conversation.findMany({
    where: { organizationId, id: { in: ids } },
    select: { id: true, product: true, region: true, startedAt: true, segments: { orderBy: { segmentIndex: 'asc' }, select: { id: true, segmentIndex: true, speaker: true, text: true } } },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
  });
  return rows.map((c) => ({
    id: c.id,
    product: c.product,
    region: c.region,
    startedAt: c.startedAt.toISOString(),
    segments: c.segments.map((s) => ({ id: s.id, index: s.segmentIndex, speaker: s.speaker, text: s.text })),
  }));
}

/** Writes a discovery result as the next taxonomy version and returns the extraction tasks to queue. */
export async function writeDiscovery(tx: Prisma.TransactionClient, task: ClaimedTask, outcome: DiscoveryOutcome): Promise<{ taxonomyVersionId: string; next: TaskSpec[] }> {
  // Version numbers are allocated one at a time per organization.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cie:taxonomy:${task.organizationId}`}))`;
  const last = await tx.taxonomyVersion.aggregate({ where: { organizationId: task.organizationId }, _max: { version: true } });
  const taxonomy = await tx.taxonomyVersion.create({
    data: {
      organizationId: task.organizationId,
      runId: task.runId,
      version: (last._max.version ?? 0) + 1,
      source: 'discovery',
      sampleSize: outcome.sampleIds.length,
      sampleCoverage: outcome.sampleCoverage,
      strata: outcome.strata as unknown as Prisma.InputJsonValue,
    },
    select: { id: true },
  });
  const proposed = new Map(outcome.topics.map((t) => [t.key, t]));
  const alive = await lockConversations(tx, task.organizationId, outcome.topics.flatMap((t) => t.evidence.map((e) => e.conversationId)));
  await tx.topic.createMany({
    data: outcome.taxonomy.map((t) => ({
      organizationId: task.organizationId,
      taxonomyVersionId: taxonomy.id,
      key: t.key,
      label: t.label,
      description: t.description,
      proposedEmerging: proposed.get(t.key)?.emerging ?? false,
      evidence: (proposed.get(t.key)?.evidence ?? []).filter((e) => alive.has(e.conversationId)),
    })),
  });
  return { taxonomyVersionId: taxonomy.id, next: extractionSpecs(task.config.conversationIds, taxonomy.id) };
}

/**
 * Stores validated extractions with their evidence and topic assignments. Conversations that
 * already have an extraction in this run (an earlier attempt) are skipped, so retries are
 * idempotent. Evidence segment IDs were checked against the conversation by the agent validators;
 * the composite foreign keys also keep every row inside the organization.
 *
 * Conversations deleted while the models worked are left out. Before, one deletion made the whole
 * write fail on a foreign key, and the retry paid for every other conversation again (P401).
 */
export async function writeExtractions(tx: Prisma.TransactionClient, task: ClaimedTask, taxonomyVersionId: string, records: ExtractionRecord[]): Promise<number> {
  if (records.length === 0) return 0;
  const existing = new Set(
    (await tx.extraction.findMany({ where: { organizationId: task.organizationId, runId: task.runId, conversationId: { in: records.map((r) => r.conversationId) } }, select: { conversationId: true } })).map((e) => e.conversationId),
  );
  const alive = await lockConversations(tx, task.organizationId, records.map((r) => r.conversationId));
  const fresh = records.filter((r) => alive.has(r.conversationId) && !existing.has(r.conversationId));
  if (fresh.length === 0) return 0;
  const topics = new Map((await tx.topic.findMany({ where: { organizationId: task.organizationId, taxonomyVersionId }, select: { id: true, key: true } })).map((t) => [t.key, t.id]));
  const extractions: Prisma.ExtractionCreateManyInput[] = [];
  const evidence: Prisma.EvidenceSpanCreateManyInput[] = [];
  const assignments: Prisma.TopicAssignmentCreateManyInput[] = [];
  for (const r of fresh) {
    const id = crypto.randomUUID();
    const fields = Object.fromEntries(Object.entries(r.fields).map(([name, f]) => [name, { status: f.status, value: f.value, review: f.review, reasons: f.reasons, critic: f.critic }]));
    extractions.push({
      id,
      organizationId: task.organizationId,
      runId: task.runId,
      conversationId: r.conversationId,
      taxonomyVersionId,
      schemaVersion: EXTRACTION_VERSION,
      status: r.status,
      fields,
      confidence: r.confidence,
      modelConfidence: r.modelConfidence,
      support: r.support,
      rounds: r.rounds,
      modelCalls: r.modelCalls,
      flags: r.flags,
    });
    for (const [field, f] of Object.entries(r.fields)) {
      for (const e of f.evidence) evidence.push({ organizationId: task.organizationId, extractionId: id, conversationId: r.conversationId, segmentId: e.segmentId, field, start: e.start, end: e.end, quote: e.quote.slice(0, 1500) });
    }
    // A conversation with no quotable topic is filed under "unclassified" (not a claim: no evidence),
    // so topic counts add up to the conversations analysed and the explorer can list it.
    const unclassifiedId = topics.get(UNKNOWN_TOPIC);
    if (r.topics.length === 0 && unclassifiedId) {
      assignments.push({ organizationId: task.organizationId, extractionId: id, conversationId: r.conversationId, topicId: unclassifiedId, rank: 0, confidence: 0, review: 'accepted', reasons: ['no_quotable_topic'] });
    }
    r.topics.forEach((t, rank) => {
      const topicId = topics.get(t.key);
      if (!topicId) return;
      assignments.push({ organizationId: task.organizationId, extractionId: id, conversationId: r.conversationId, topicId, rank, confidence: t.confidence, review: t.review, reasons: t.reasons });
      for (const e of t.evidence) evidence.push({ organizationId: task.organizationId, extractionId: id, conversationId: r.conversationId, segmentId: e.segmentId, field: 'topic', topicKey: t.key, start: e.start, end: e.end, quote: e.quote.slice(0, 1500) });
    });
  }
  await tx.extraction.createMany({ data: extractions });
  if (evidence.length) await tx.evidenceSpan.createMany({ data: evidence });
  if (assignments.length) await tx.topicAssignment.createMany({ data: assignments });
  return fresh.length;
}

/**
 * The organization's product names, most used first: what the product of a conversation can be. The
 * names come from uploaded files, so they are data to the model like any transcript. More names than
 * `limit` are not a catalogue but free text, and then the model is not held to them.
 */
export async function productNames(prisma: PrismaClient, organizationId: string, limit: number): Promise<string[]> {
  const rows = await prisma.conversation.groupBy({ by: ['product'], where: { organizationId, product: { not: null } }, _count: { _all: true }, orderBy: [{ _count: { product: 'desc' } }, { product: 'asc' }], take: limit + 1 });
  const names = rows.map((r) => r.product!.trim()).filter((n) => n.length > 0 && n.length <= 120);
  return rows.length > limit ? [] : names;
}

/** Conversations in a task that already have an extraction in this run (from an earlier attempt). */
export async function extractedConversationIds(prisma: PrismaClient, task: ClaimedTask, ids: string[]): Promise<Set<string>> {
  const rows = await prisma.extraction.findMany({ where: { organizationId: task.organizationId, runId: task.runId, conversationId: { in: ids } }, select: { conversationId: true } });
  return new Set(rows.map((r) => r.conversationId));
}
