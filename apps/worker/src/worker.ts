import { hostname } from 'node:os';
import { mockHandlers } from '@cie/agents';
import { applyRetention, executeAction, expireActions, expireReservations, reconcileActions, reconcileAnalysis, reconcileAudioJobs, reconcileIngestionJobs, relayOutbox, runAudioJob, runIngestionJob, sweepStoredFiles, type ClaimedTask, type PrismaClient, systemLoad } from '@cie/db';
import { contextFromTraceparent, noMetrics, type MetricEmitter } from '@cie/observability';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { createProvider, type LlmProvider } from '@cie/providers';
import { createStore, type ObjectStore } from '@cie/storage';
import { createTranscription, type TranscriptionProvider } from '@cie/transcription';
import { Worker, type ConnectionOptions } from 'bullmq';
import type { Logger } from 'pino';
import type { WorkerConfig } from './config';
import { AUDIO_QUEUE_NAME, AudioJobMessage, ActionJob, createTaskQueue, IngestionJobMessage, publishEvent, QUEUE_NAME, TaskJob } from './queue';
import { runTask, type TaskOutcome } from './runner';

export interface StartWorkerOptions {
  config: WorkerConfig;
  prisma: PrismaClient;
  logger: Logger;
  connection: ConnectionOptions;
  /** Defaults to the configured provider (mock unless explicitly configured). */
  provider?: LlmProvider;
  /** Defaults to the configured storage. */
  store?: ObjectStore;
  /** Totals and levels for the operator's alarms. Nothing is measured without it. */
  metrics?: MetricEmitter;
  /** Defaults to the configured transcription (mock unless explicitly configured). */
  transcription?: TranscriptionProvider;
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
  reconcileOnce(): Promise<{ expired: number; reannounced: number; expiredActions: number; actions: { recovered: number; exhausted: number; reannounced: number }; ingestionJobs: { requeued: number; reannounced: number; exhausted: number }; audioJobs: { requeued: number; reannounced: number; exhausted: number }; storedFiles: number }>;
  /** The background loops have run recently: used by the container health check. */
  healthy(): boolean;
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
  const audioQueue = createTaskQueue(connection, config.QUEUE_PREFIX, AUDIO_QUEUE_NAME);
  const transcription = options.transcription ?? createTranscription(config.transcription);
  const store = options.store ?? createStore(config.storage);
  // Another environment's uploads may be in the default folder; only storage chosen on purpose is swept.
  const ownStorage = options.store !== undefined || config.storage.driver === 's3' || config.storage.explicit;
  const log = logger.child({ workerId });
  const metrics = options.metrics ?? noMetrics;

  const tracer = trace.getTracer('cie-worker');
  // Each job runs in a CONSUMER span whose parent is the API request that created the work.
  const handle = async (job: { name: string; id?: string; data: unknown; attemptsMade: number; timestamp: number; delay: number }) =>
    tracer.startActiveSpan(`job ${job.name}`, { kind: SpanKind.CONSUMER, attributes: { 'messaging.operation.type': 'process', 'cie.job.attempt': job.attemptsMade + 1, 'cie.job.wait_ms': Math.max(0, Date.now() - job.timestamp - job.delay) } }, contextFromTraceparent((job.data as { traceparent?: unknown }).traceparent), async (span) => {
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
    });
  const consume = (name: string, concurrency: number) => {
    const w = new Worker(name, handle, { connection, prefix: config.QUEUE_PREFIX, concurrency, autorun: true, lockDuration: config.QUEUE_LOCK_MS, stalledInterval: Math.max(1_000, Math.floor(config.QUEUE_LOCK_MS / 3)), maxStalledCount: 10 });
    w.on('error', (error) => log.warn({ err: { name: error.name } }, 'queue connection error'));
    return w;
  };
  const workers = [...(config.WORKER_ROLES.has('analysis') ? [consume(QUEUE_NAME, config.WORKER_CONCURRENCY)] : []), ...(config.WORKER_ROLES.has('audio') ? [consume(AUDIO_QUEUE_NAME, config.AUDIO_CONCURRENCY)] : [])];

  async function processJob(job: { name: string; id?: string; data: unknown }): Promise<string> {
      if (job.name === 'audio') {
        const msg = AudioJobMessage.safeParse(job.data);
        if (!msg.success) {
          log.warn({ jobId: job.id }, 'malformed job ignored');
          return 'invalid';
        }
        const outcome = await runAudioJob(prisma, msg.data.organizationId, msg.data.audioJobId, workerId, transcription, { store, ingest: config.ingest, leaseMs: config.TASK_LEASE_MS, heartbeatMs: Math.min(1_000, config.HEARTBEAT_MS), timeoutMs: config.AUDIO_TIMEOUT_MS, shutdown: shutdown.signal });
        log.info({ audioJobId: msg.data.audioJobId, outcome }, 'audio job finished');
        return outcome;
      }
      if (job.name === 'ingestion') {
        const msg = IngestionJobMessage.safeParse(job.data);
        if (!msg.success) {
          log.warn({ jobId: job.id }, 'malformed job ignored');
          return 'invalid';
        }
        const outcome = await runIngestionJob(prisma, msg.data.organizationId, msg.data.jobId, config.ingest, { store, heartbeatMs: config.HEARTBEAT_MS });
        log.info({ ingestionJobId: msg.data.jobId, outcome }, 'ingestion job finished');
        return outcome;
      }
      if (job.name === 'action') {
        const action = ActionJob.safeParse(job.data);
        if (!action.success) {
          log.warn({ jobId: job.id }, 'malformed job ignored');
          return 'invalid';
        }
        const outcome = await executeAction(prisma, action.data.organizationId, action.data.proposalId, workerId, { fail: options.failAction, leaseMs: config.TASK_LEASE_MS });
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
          metrics,
          shutdown: shutdown.signal,
          beforeCommit: options.beforeCommit,
        },
        parsed.data,
      );
      if (outcome === 'succeeded') metrics.count('TasksSucceeded');
      else if (outcome === 'failed' || outcome === 'dead_lettered') metrics.count('TasksFailed');
      else if (outcome === 'retried') metrics.count('TasksRetried');
      options.onTask?.(parsed.data, outcome);
      return outcome;
  }
  audioQueue.on('error', (error) => log.warn({ err: { name: error.name } }, 'queue connection error'));
  queue.on('error', (error) => log.warn({ err: { name: error.name } }, 'queue connection error'));
  await Promise.all(workers.map((w) => w.waitUntilReady()));

  let lastRelay = Date.now();
  const relay = async () => {
    const r = await relayOutbox(prisma, (event) => publishEvent(queue, event, audioQueue));
    lastRelay = Date.now();
    return r;
  };
  const reconcile = async () => {
    const result = await reconcileAnalysis(prisma, { orphanAfterMs: config.ORPHAN_AFTER_MS });
    // Approvals that ran out of time become expired, so nothing executes on a stale decision.
    const expired = await expireActions(prisma);
    const reservations = await expireReservations(prisma);
    const actions = await reconcileActions(prisma, { staleAfterMs: config.ORPHAN_AFTER_MS });
    const jobs = await reconcileIngestionJobs(prisma, { staleAfterMs: config.ORPHAN_AFTER_MS, store });
    const audio = await reconcileAudioJobs(prisma, { staleAfterMs: config.ORPHAN_AFTER_MS, store });
    // Storage that is away must not stop the recovery of everything else.
    const storedFiles = ownStorage ? await sweepStoredFiles(prisma, store).catch((error: unknown) => {
      metrics.count('StorageErrors');
      log.warn({ code: (error as { reason?: string }).reason ?? 'unknown' }, 'upload storage could not be swept');
      return 0;
    }) : 0;
    if (storedFiles) log.warn({ storedFiles }, 'removed stored uploads that nothing needed');
    if (audio.requeued + audio.exhausted + audio.reannounced + reservations + actions.recovered + actions.exhausted + actions.reannounced + jobs.requeued + jobs.exhausted + jobs.reannounced > 0) log.warn({ actions, jobs, audio, reservations }, 'recovered interrupted work');
    return { ...result, expiredActions: expired, actions, ingestionJobs: jobs, audioJobs: audio, storedFiles };
  };
  const relayLoop = loop('relay', config.RELAY_INTERVAL_MS, log, relay);
  // Deletes what is past its retention; hourly is enough, and every worker may run it.
  const retentionLoop = loop('retention', 3_600_000, log, async () => {
    const r = await applyRetention(prisma);
    if (r.conversations + r.threads > 0) log.info(r, 'retention applied');
  }, 60_000);
  const reconcileLoop = loop('reconcile', config.RECONCILE_INTERVAL_MS, log, reconcile, config.RECONCILE_INTERVAL_MS);
  const metricsLoop = options.metrics
    ? loop('metrics', 30_000, log, async () => {
        // Every worker reports the same system; the alarms look at the highest value.
        const load = await systemLoad(prisma);
        metrics.gauge('WorkWaiting', load.waiting, 'Count');
        metrics.gauge('WorkRunning', load.running, 'Count');
        metrics.gauge('OldestWaitingSeconds', load.oldestWaitingSeconds, 'Seconds');
        metrics.gauge('OutboxUnsent', load.unsent, 'Count');
        metrics.gauge('DeadLettered', load.deadLettered, 'Count');
        // No value at all means no worker: that is what the alarm on this one looks for.
        metrics.gauge('WorkerAlive', 1, 'Count');
      }, 1_000)
    : null;
  log.info({ provider: provider.name, model: provider.model, concurrency: config.WORKER_CONCURRENCY }, 'worker started');

  let stopping: Promise<void> | null = null;
  return {
    workerId,
    relayOnce: relay,
    healthy: () => !stopping && Date.now() - lastRelay < Math.max(60_000, 4 * config.RELAY_INTERVAL_MS),
    reconcileOnce: reconcile,
    stop() {
      stopping ??= (async () => {
        log.info('worker stopping');
        await Promise.all([relayLoop.stop(), reconcileLoop.stop(), retentionLoop.stop(), metricsLoop?.stop()]);
        const grace = setTimeout(() => shutdown.abort(), config.SHUTDOWN_GRACE_MS);
        try {
          await Promise.all(workers.map((w) => w.close()));
        } finally {
          clearTimeout(grace);
          shutdown.abort();
          await Promise.all([queue.close(), audioQueue.close()]);
        }
        metrics.stop();
        log.info('worker stopped');
      })();
      return stopping;
    },
  };
}
