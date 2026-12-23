import type { PrismaClient } from '@prisma/client';

export const METRIC_WINDOWS = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 } as const;
export type MetricWindow = keyof typeof METRIC_WINDOWS;

export interface OpsMetrics {
  window: { from: string; to: string };
  llm: Array<{ purpose: string; provider: string; model: string; calls: number; failures: number; byErrorKind: Record<string, number>; estimatedUsage: number; inputTokens: number; outputTokens: number; costUsd: number; unpricedCalls: number; p50Ms: number; p95Ms: number }>;
  tasks: Array<{ stage: string; finished: number; succeeded: number; failed: number; retried: number; p50Ms: number | null; p95Ms: number | null; perHour: number }>;
  queue: { outboxPending: number; outboxOldestAgeMs: number | null; tasksQueued: number; tasksRunning: number; ingestionJobsQueued: number; ingestionJobsRunning: number; actionsApproved: number; actionsExecuting: number };
}

/**
 * Measured, not estimated: LLM calls, tokens, cost and latency from the llm_calls ledger, task
 * throughput and retries from agent_tasks, and queue depth from the outbox, for one organization.
 */
export async function opsMetrics(prisma: PrismaClient, organizationId: string, window: MetricWindow, now = new Date()): Promise<OpsMetrics> {
  const from = new Date(now.getTime() - METRIC_WINDOWS[window]);
  const [llm, errors, tasks, outbox, taskCounts, jobs, actions] = await Promise.all([
    prisma.$queryRaw<Array<{ purpose: string; provider: string; model: string; calls: bigint; failures: bigint; estimated: bigint; input: bigint; output: bigint; cost: bigint | null; unpriced: bigint; p50: number; p95: number }>>`
      SELECT purpose, provider, model, count(*) AS calls, count(*) FILTER (WHERE status <> 'succeeded') AS failures,
             count(*) FILTER (WHERE estimated_usage) AS estimated, coalesce(sum(input_tokens), 0)::bigint AS input,
             coalesce(sum(output_tokens), 0)::bigint AS output, sum(cost_micros)::bigint AS cost,
             count(*) FILTER (WHERE cost_micros IS NULL) AS unpriced,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95
      FROM llm_calls WHERE organization_id = ${organizationId}::uuid AND created_at >= ${from} AND created_at < ${now}
      GROUP BY purpose, provider, model ORDER BY calls DESC`,
    prisma.$queryRaw<Array<{ purpose: string; provider: string; model: string; kind: string; n: bigint }>>`
      SELECT purpose, provider, model, coalesce(error_kind, 'unknown') AS kind, count(*) AS n FROM llm_calls
      WHERE organization_id = ${organizationId}::uuid AND created_at >= ${from} AND created_at < ${now} AND status <> 'succeeded'
      GROUP BY 1, 2, 3, 4`,
    prisma.$queryRaw<Array<{ stage: string; finished: bigint; succeeded: bigint; failed: bigint; retried: bigint; p50: number | null; p95: number | null }>>`
      SELECT stage, count(*) AS finished, count(*) FILTER (WHERE status = 'succeeded') AS succeeded,
             count(*) FILTER (WHERE status IN ('failed_permanent', 'dead_lettered')) AS failed, count(*) FILTER (WHERE attempt > 1) AS retried,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - started_at) * 1000) AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - started_at) * 1000) AS p95
      FROM agent_tasks WHERE organization_id = ${organizationId}::uuid AND finished_at >= ${from} AND finished_at < ${now} AND started_at IS NOT NULL
      GROUP BY stage ORDER BY stage`,
    prisma.$queryRaw<Array<{ pending: bigint; oldest: Date | null }>>`
      SELECT count(*) AS pending, min(created_at) AS oldest FROM outbox_events WHERE organization_id = ${organizationId}::uuid AND published_at IS NULL`,
    prisma.agentTask.groupBy({ by: ['status'], where: { organizationId, status: { in: ['pending', 'leased', 'running', 'failed_retryable'] } }, _count: { _all: true } }),
    prisma.ingestionJob.groupBy({ by: ['status'], where: { organizationId, status: { in: ['queued', 'running'] } }, _count: { _all: true } }),
    prisma.actionProposal.groupBy({ by: ['status'], where: { organizationId, status: { in: ['approved', 'executing'] } }, _count: { _all: true } }),
  ]);
  const hours = METRIC_WINDOWS[window] / 3_600_000;
  const count = <T extends { status: string; _count: { _all: number } }>(rows: T[], s: string) => rows.find((r) => r.status === s)?._count._all ?? 0;
  return {
    window: { from: from.toISOString(), to: now.toISOString() },
    llm: llm.map((r) => ({
      purpose: r.purpose,
      provider: r.provider,
      model: r.model,
      calls: Number(r.calls),
      failures: Number(r.failures),
      byErrorKind: Object.fromEntries(errors.filter((e) => e.purpose === r.purpose && e.provider === r.provider && e.model === r.model).map((e) => [e.kind, Number(e.n)])),
      estimatedUsage: Number(r.estimated),
      inputTokens: Number(r.input),
      outputTokens: Number(r.output),
      costUsd: Number(r.cost ?? 0n) / 1e6,
      unpricedCalls: Number(r.unpriced),
      p50Ms: Math.round(r.p50),
      p95Ms: Math.round(r.p95),
    })),
    tasks: tasks.map((r) => ({
      stage: r.stage,
      finished: Number(r.finished),
      succeeded: Number(r.succeeded),
      failed: Number(r.failed),
      retried: Number(r.retried),
      p50Ms: r.p50 === null ? null : Math.round(r.p50),
      p95Ms: r.p95 === null ? null : Math.round(r.p95),
      perHour: Math.round((Number(r.finished) / hours) * 100) / 100,
    })),
    queue: {
      outboxPending: Number(outbox[0]?.pending ?? 0n),
      outboxOldestAgeMs: outbox[0]?.oldest ? now.getTime() - outbox[0].oldest.getTime() : null,
      tasksQueued: count(taskCounts, 'pending') + count(taskCounts, 'failed_retryable'),
      tasksRunning: count(taskCounts, 'leased') + count(taskCounts, 'running'),
      ingestionJobsQueued: count(jobs, 'queued'),
      ingestionJobsRunning: count(jobs, 'running'),
      actionsApproved: count(actions, 'approved'),
      actionsExecuting: count(actions, 'executing'),
    },
  };
}

export interface SystemLoad {
  /** Work that waits: analysis tasks, uploads, recordings and approved actions. */
  waiting: number;
  running: number;
  /** How long the oldest piece of due work has waited, in seconds. */
  oldestWaitingSeconds: number;
  /** Messages not yet handed to the queue. */
  unsent: number;
  /** Tasks given up on in the last hour. */
  deadLettered: number;
}

/**
 * How the whole system is doing, for the operator's alarms: counts over all organizations, no row and
 * no id. Never returned to a user; opsMetrics() is what an organization sees of itself.
 */
export async function systemLoad(prisma: PrismaClient): Promise<SystemLoad> {
  const [r] = await prisma.$queryRaw<Array<{ waiting: bigint; running: bigint; oldest: number | null; unsent: bigint; dead: bigint }>>`
    WITH work AS (
      SELECT status::text IN ('pending', 'failed_retryable') AS waits, status::text IN ('leased', 'running') AS runs, created_at AS since FROM agent_tasks WHERE status IN ('pending', 'failed_retryable', 'leased', 'running')
      UNION ALL SELECT status::text = 'queued', status::text = 'running', created_at FROM ingestion_jobs WHERE status IN ('queued', 'running')
      UNION ALL SELECT status::text = 'queued', status::text = 'running', created_at FROM audio_jobs WHERE status IN ('queued', 'running')
      UNION ALL SELECT status::text = 'approved', status::text = 'executing', updated_at FROM action_proposals WHERE status IN ('approved', 'executing')
    )
    SELECT count(*) FILTER (WHERE waits) AS waiting, count(*) FILTER (WHERE runs) AS running,
           extract(epoch FROM now() - min(since) FILTER (WHERE waits AND since <= now()))::float8 AS oldest,
           (SELECT count(*) FROM outbox_events WHERE published_at IS NULL AND dead_lettered_at IS NULL AND available_at <= now()) AS unsent,
           (SELECT count(*) FROM agent_tasks WHERE status = 'dead_lettered' AND finished_at > now() - interval '1 hour') AS dead
    FROM work`;
  return { waiting: Number(r!.waiting), running: Number(r!.running), oldestWaitingSeconds: Math.max(0, Math.round(r!.oldest ?? 0)), unsent: Number(r!.unsent), deadLettered: Number(r!.dead) };
}
