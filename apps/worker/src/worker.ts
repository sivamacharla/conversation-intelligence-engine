import { hostname } from 'node:os';
import { mockHandlers } from '@cie/agents';
import { executeAction, expireActions, reconcileAnalysis, reconcileIngestionJobs, relayOutbox, runIngestionJob, type ClaimedTask, type PrismaClient } from '@cie/db';
import { contextFromTraceparent } from '@cie/observability';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { createProvider, type LlmProvider } from '@cie/providers';
import { Worker, type ConnectionOptions } from 'bullmq';
import type { Logger } from 'pino';
import type { WorkerConfig } from './config';
import { ActionJob, createTaskQueue, IngestionJobMessage, publishEvent, QUEUE_NAME, TaskJob } from './queue';
import { runTask, type TaskOutcome } from './runner';

export interface StartWorkerOptions {
  config: WorkerConfig;
  prisma: PrismaClient;
  logger: Logger;
  connection: ConnectionOptions;
  /** Defaults to the configured provider (mock unless explicitly configured). */
  provider?: LlmProvider;
  workerId?: string;
  onTask?: (job: TaskJob, outcome: TaskOutcome) => void;
  beforeCommit?: (task: ClaimedTask) => Promise<void>;
  /** Test hook: make the mock action executor fail on these attempts. */
  failAction?: (attempt: number) => boolean;
  onAction?: (job: ActionJob, outcome: 'executed' | 'failed' | 'skipped') => void;
}

export interface RunningWorker {
  workerId: string;
  /** Stops taking jobs, waits up to SHUTDOWN_GRACE_MS for running ones, then aborts them. */
  stop(): Promise<void>;
  relayOnce(): Promise<{ published: number; failed: number }>;
  reconcileOnce(): Promise<{ expired: number; reannounced: number; expiredActions: number; ingestionJobs: { requeued: number; reannounced: number } }>;
}

/** A self-rescheduling loop (no overlap between runs) that backs off after errors. */
function loop(name: string, intervalMs: number, logger: Logger, fn: () => Promise<unknown>, initialDelayMs = 0): { stop: () => Promise<void> } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let running: Promise<unknown> = Promise.resolve();
  let failures = 0;
  const tick = () => {
    if (stopped) return;
    running = fn()
      .then(() => {
        failures = 0;
      })
      .catch((error: unknown) => {
        failures++;
        logger.warn({ loop: name, failures, err: error instanceof Error ? { name: error.name } : undefined }, 'background loop failed');
      })
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, Math.min(30_000, intervalMs * 2 ** Math.min(failures, 6)));
      });
  };
  timer = setTimeout(tick, initialDelayMs);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running.catch(() => undefined);
    },
  };
}

export async function startWorker(options: StartWorkerOptions): Promise<RunningWorker> {
  const { config, prisma, logger, connection } = options;
  const workerId = options.workerId ?? `${hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
  const provider = options.provider ?? createProvider(config.provider, { handlers: mockHandlers });
  const shutdown = new AbortController();
  const queue = createTaskQueue(connection, config.QUEUE_PREFIX);
  const log = logger.child({ workerId });

  const tracer = trace.getTracer('cie-worker');
  const worker = new Worker(
    QUEUE_NAME,
    // Each job runs in a CONSUMER span whose parent is the API request that created the work.
    async (job) =>
      tracer.startActiveSpan(`job ${job.name}`, { kind: SpanKind.CONSUMER, attributes: { 'messaging.operation.type': 'process', 'cie.job.attempt': job.attemptsMade + 1 } }, contextFromTraceparent((job.data as { traceparent?: unknown }).traceparent), async (span) => {
        try {
          const outcome = await processJob(job);
          span.setAttribute('cie.job.outcome', String(outcome));
          return outcome;
        } catch (error) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw error;
        } finally {
          span.end();
        }
      }),
    { connection, prefix: config.QUEUE_PREFIX, concurrency: config.WORKER_CONCURRENCY, autorun: true },
  );

  async function processJob(job: { name: string; id?: string; data: unknown }): Promise<string> {
      if (job.name === 'ingestion') {
        const msg = IngestionJobMessage.safeParse(job.data);
        if (!msg.success) {
          log.warn({ jobId: job.id }, 'malformed job ignored');
          return 'invalid';
        }
        const outcome = await runIngestionJob(prisma, msg.data.organizationId, msg.data.jobId, config.ingest, { heartbeatMs: config.HEARTBEAT_MS });
        log.info({ ingestionJobId: msg.data.jobId, outcome }, 'ingestion job finished');
        return outcome;
      }
      if (job.name === 'action') {
        const action = ActionJob.safeParse(job.data);
        if (!action.success) {
          log.warn({ jobId: job.id }, 'malformed job ignored');
          return 'invalid';
        }
        const outcome = await executeAction(prisma, action.data.organizationId, action.data.proposalId, workerId, { fail: options.failAction });
        log.info({ proposalId: action.data.proposalId, outcome }, 'action job finished');
        options.onAction?.(action.data, outcome);
        return outcome;
      }
      const parsed = TaskJob.safeParse(job.data);
      if (!parsed.success) {
        log.warn({ jobId: job.id }, 'malformed job ignored');
        return 'invalid';
      }
      const outcome = await runTask(
        {
          prisma,
          logger: log,
          workerId,
          provider,
          leaseMs: config.TASK_LEASE_MS,
          heartbeatMs: config.HEARTBEAT_MS,
          llmTimeoutMs: config.LLM_TIMEOUT_MS,
          llmMaxAttempts: config.LLM_MAX_ATTEMPTS,
          extractionConcurrency: config.EXTRACTION_CONCURRENCY,
          prices: config.prices,
          shutdown: shutdown.signal,
          beforeCommit: options.beforeCommit,
        },
        parsed.data,
      );
      options.onTask?.(parsed.data, outcome);
      return outcome;
  }
  worker.on('error', (error) => log.warn({ err: { name: error.name } }, 'queue connection error'));
  queue.on('error', (error) => log.warn({ err: { name: error.name } }, 'queue connection error'));
  await worker.waitUntilReady();

  const relay = () => relayOutbox(prisma, (event) => publishEvent(queue, event));
  const reconcile = async () => {
    const result = await reconcileAnalysis(prisma, { orphanAfterMs: config.ORPHAN_AFTER_MS });
    // Approvals that ran out of time become expired, so nothing executes on a stale decision.
    const expired = await expireActions(prisma);
    const jobs = await reconcileIngestionJobs(prisma, { staleAfterMs: config.ORPHAN_AFTER_MS });
    return { ...result, expiredActions: expired, ingestionJobs: jobs };
  };
  const relayLoop = loop('relay', config.RELAY_INTERVAL_MS, log, relay);
  const reconcileLoop = loop('reconcile', config.RECONCILE_INTERVAL_MS, log, reconcile, config.RECONCILE_INTERVAL_MS);
  log.info({ provider: provider.name, model: provider.model, concurrency: config.WORKER_CONCURRENCY }, 'worker started');

  let stopping: Promise<void> | null = null;
  return {
    workerId,
    relayOnce: relay,
    reconcileOnce: reconcile,
    stop() {
      stopping ??= (async () => {
        log.info('worker stopping');
        await Promise.all([relayLoop.stop(), reconcileLoop.stop()]);
        const grace = setTimeout(() => shutdown.abort(), config.SHUTDOWN_GRACE_MS);
        try {
          await worker.close();
        } finally {
          clearTimeout(grace);
          shutdown.abort();
          await queue.close();
        }
        log.info('worker stopped');
      })();
      return stopping;
    },
  };
}
