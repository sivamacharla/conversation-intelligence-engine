import {
  AgentInputError,
  extractWithCritic,
  fitConversation,
  looksLikeInjection,
  mapLimit,
  MAX_PRODUCTS,
  proposeTaxonomy,
  stratifiedSample,
  stratumOf,
  type AgentContext,
  type ExtractionRecord,
} from '@cie/agents';
import {
  abandonTask,
  claimTask,
  completeTask,
  dbBudgetGate,
  extractedConversationIds,
  ExtractInput,
  failTask,
  heartbeatTask,
  LeaseLostError,
  llmCallRecorder,
  loadConversationViews,
  organizationGate,
  productNames,
  RunNotActiveError,
  type ClaimedTask,
  type PrismaClient,
  writeDiscovery,
  writeExtractions,
  writeUnderLease,
} from '@cie/db';
import type { MetricEmitter } from '@cie/observability';
import { allGates, countModelCall, guardProvider, ProviderError, type LlmProvider, type PriceTable, type ProviderErrorKind } from '@cie/providers';
import type { Logger } from 'pino';
import type { TaskJob } from './queue';

export interface RunnerDeps {
  prisma: PrismaClient;
  logger: Logger;
  workerId: string;
  /** The configured provider (mock unless explicitly configured), before budget/retry wrappers. */
  provider: LlmProvider;
  leaseMs: number;
  heartbeatMs: number;
  llmTimeoutMs: number;
  llmMaxAttempts: number;
  extractionConcurrency: number;
  /** Model prices; cost is tracked (and cost limits enforced) only for priced models. */
  prices?: PriceTable;
  /** Totals for the operator's alarms. */
  metrics?: MetricEmitter;
  /** Aborted when the worker is shutting down. */
  shutdown: AbortSignal;
  /** Test hook: called after the stage's model work, before its results are committed. */
  beforeCommit?: (task: ClaimedTask) => Promise<void>;
}

export type TaskOutcome = 'skipped' | 'succeeded' | 'retried' | 'dead_lettered' | 'failed' | 'cancelled' | 'lease_lost';

/** Provider errors that one conversation can cause on its own; anything else affects the whole task. */
const PER_CONVERSATION: ReadonlySet<ProviderErrorKind> = new Set(['context_too_large', 'invalid_output', 'refused']);

type ConversationFailure = { conversationId: string; kind: string };

/** failTask reports "lost" when the lease was already gone. */
async function failed(result: Promise<'retried' | 'dead_lettered' | 'failed' | 'lost' | 'cancelled'>): Promise<TaskOutcome> {
  const r = await result;
  return r === 'lost' ? 'lease_lost' : r;
}

function kindOf(error: unknown): string {
  if (error instanceof ProviderError) return error.kind;
  if (error instanceof AgentInputError) return 'invalid_input';
  return 'internal';
}

/**
 * Runs one queued task end to end. The queue only says "look at task X"; the database decides
 * whether it may run (compare-and-set claim), and every write is fenced on the lease.
 */
export async function runTask(deps: RunnerDeps, job: TaskJob): Promise<TaskOutcome> {
  const { prisma, logger, workerId } = deps;
  const task = await claimTask(prisma, { organizationId: job.organizationId, taskId: job.taskId, workerId, leaseMs: deps.leaseMs });
  if (!task) return 'skipped';
  const log = logger.child({ taskId: task.id, runId: task.runId, stage: task.stage, attempt: task.attempt });
  log.info('task claimed');

  if (task.config.provider !== deps.provider.name || task.config.model !== deps.provider.model) {
    // Never run a task on a different provider or model than the run was created for.
    return finish(await failed(failTask(prisma, task, workerId, { retryable: false, code: 'provider_mismatch', message: 'This worker is configured for a different model provider than the run.' })), log);
  }

  const controller = new AbortController();
  const onShutdown = () => controller.abort();
  deps.shutdown.addEventListener('abort', onShutdown);
  let stopReason: 'lease' | 'run' | null = null;
  const beat = setInterval(() => {
    heartbeatTask(prisma, task, workerId, deps.leaseMs)
      .then((ok) => {
        if (!ok && !stopReason) {
          stopReason = 'run';
          controller.abort();
        }
      })
      .catch(() => undefined);
  }, deps.heartbeatMs);

  const recorder = llmCallRecorder(prisma, task, { prices: deps.prices, onLost: (count) => log.warn({ count }, 'provider call metadata could not be stored') });
  const runGate = dbBudgetGate(prisma, {
    organizationId: task.organizationId,
    runId: task.runId,
    maxRequests: task.config.budget.maxRequests,
    maxTokens: task.config.budget.maxTokens,
    maxCostUsd: task.config.budget.maxCostUsd,
    prices: deps.prices,
  });
  // A paid call must fit the run's budget and the organization's daily and monthly limits.
  const gate = deps.provider.name === 'mock' ? runGate : allGates(runGate, organizationGate(prisma, { organizationId: task.organizationId, provider: deps.provider.name, prices: deps.prices ?? {} }));
  const provider = guardProvider(deps.provider, {
    gate,
    onCall: (record) => {
      recorder.record(record);
      if (deps.metrics) countModelCall(deps.metrics, record, deps.prices ?? {});
    },
    onRefusal: () => deps.metrics?.count('BudgetRefusals'),
    // Nobody is waiting on the line here, so a rate limit is waited out for as long as it says.
    retries: { maxAttempts: deps.llmMaxAttempts, maxRetryAfterMs: 60_000, onRetry: (info) => log.warn({ purpose: info.purpose, kind: info.kind, delayMs: info.delayMs }, 'provider call retried') },
    onFallback: (event) => {
      deps.metrics?.count('ModelFallbacks');
      log.warn(event, 'model unavailable, fallback used');
    },
  });
  const ctx: AgentContext = { provider, signal: controller.signal, timeoutMs: deps.llmTimeoutMs, repairAttempts: 1 };

  try {
    if (task.stage === 'discover') return finish(await runDiscovery(deps, task, ctx, recorder), log);
    if (task.stage === 'extract') return finish(await runExtraction(deps, task, ctx, recorder), log);
    return finish(await failed(failTask(prisma, task, workerId, { retryable: false, code: 'unknown_stage', message: 'The task stage is not known to this worker.' })), log);
  } catch (error) {
    await recorder.flush();
    if (error instanceof LeaseLostError) return finish('lease_lost', log);
    if (error instanceof RunNotActiveError || stopReason === 'run') {
      // The heartbeat stops a task when its run stopped or its lease was taken over.
      return finish((await abandonTask(prisma, task, workerId)) ? 'cancelled' : 'lease_lost', log);
    }
    if (deps.shutdown.aborted) {
      return finish(await failed(failTask(prisma, task, workerId, { retryable: true, code: 'worker_shutdown', message: 'The worker stopped before the task finished.' })), log);
    }
    const kind = kindOf(error);
    const retryable = error instanceof ProviderError ? error.retryable : !(error instanceof AgentInputError);
    log.error({ kind, err: error instanceof Error ? { name: error.name } : undefined }, 'task failed');
    return finish(await failed(failTask(prisma, task, workerId, { retryable, code: kind === 'internal' ? 'internal_error' : kind, message: retryable ? 'The task failed and will be retried.' : 'The task failed and cannot succeed on retry.' })), log);
  } finally {
    clearInterval(beat);
    deps.shutdown.removeEventListener('abort', onShutdown);
  }
}

function finish(outcome: TaskOutcome, log: Logger): TaskOutcome {
  log.info({ outcome }, 'task finished');
  return outcome;
}

async function runDiscovery(deps: RunnerDeps, task: ClaimedTask, ctx: AgentContext, recorder: ReturnType<typeof llmCallRecorder>): Promise<TaskOutcome> {
  const { prisma, workerId } = deps;
  const { options, conversationIds } = task.config;
  // Sample on metadata first; only the sample's transcripts are loaded.
  const meta = await prisma.conversation.findMany({
    where: { organizationId: task.organizationId, id: { in: conversationIds } },
    select: { id: true, product: true, region: true, startedAt: true },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
  });
  const { sample, strata } = stratifiedSample(
    meta.map((m) => ({ ...m, startedAt: m.startedAt.toISOString() })),
    options.sampleSize,
    stratumOf,
    options.seed,
  );
  const views = await loadConversationViews(prisma, task.organizationId, sample.map((s) => s.id));
  const outcome = await proposeTaxonomy(views, strata, ctx, { maxTopics: options.maxTopics });
  await recorder.flush();
  await deps.beforeCommit?.(task);
  await completeTask(prisma, task, workerId, async (tx) => {
    const { taxonomyVersionId, next } = await writeDiscovery(tx, task, outcome);
    return { output: { taxonomyVersionId, topics: outcome.taxonomy.length, sampleSize: outcome.sampleIds.length, excludedFromSample: outcome.excludedFromSample, sampleCoverage: outcome.sampleCoverage, modelCalls: outcome.modelCalls, telemetryLost: recorder.lost }, next };
  });
  return 'succeeded';
}

/** One lookup per run: every conversation of a run is held to the same names, and counting them reads the whole table. */
const catalogues = new Map<string, Promise<string[]>>();
function catalogueOf(prisma: PrismaClient, task: ClaimedTask): Promise<string[]> {
  let names = catalogues.get(task.runId);
  if (!names) {
    names = productNames(prisma, task.organizationId, MAX_PRODUCTS).then((all) => all.filter((n) => !looksLikeInjection(n)));
    names.catch(() => catalogues.delete(task.runId));
    if (catalogues.size >= 100) catalogues.delete(catalogues.keys().next().value!);
    catalogues.set(task.runId, names);
  }
  return names;
}

async function runExtraction(deps: RunnerDeps, task: ClaimedTask, ctx: AgentContext, recorder: ReturnType<typeof llmCallRecorder>): Promise<TaskOutcome> {
  const { prisma, workerId } = deps;
  const input = ExtractInput.parse(task.input);
  const taxonomy = await prisma.topic.findMany({ where: { organizationId: task.organizationId, taxonomyVersionId: input.taxonomyVersionId }, select: { key: true, label: true, description: true }, orderBy: { key: 'asc' } });
  if (taxonomy.length === 0) {
    return failed(failTask(prisma, task, workerId, { retryable: false, code: 'taxonomy_missing', message: 'The taxonomy for this task was not found.' }));
  }
  const done = await extractedConversationIds(prisma, task, input.conversationIds);
  const wanted = input.conversationIds.filter((id) => !done.has(id));
  // Scoped to the task's organization: an ID from anywhere else simply does not load.
  const [views, products] = await Promise.all([loadConversationViews(prisma, task.organizationId, wanted), catalogueOf(prisma, task)]);
  const loaded = new Set(views.map((v) => v.id));
  const failures: ConversationFailure[] = wanted.filter((id) => !loaded.has(id)).map((conversationId) => ({ conversationId, kind: 'not_found' }));
  let taskError: ProviderError | null = null;
  const records = await mapLimit(views, deps.extractionConcurrency, async (conversation): Promise<ExtractionRecord | null> => {
    if (taskError || ctx.signal?.aborted) return null;
    try {
      const { view, truncated } = fitConversation(conversation);
      const record = await extractWithCritic(view, taxonomy, ctx, { maxRounds: task.config.options.criticRounds, products });
      if (truncated) record.flags.push('transcript_truncated');
      return record;
    } catch (error) {
      if (error instanceof ProviderError && !PER_CONVERSATION.has(error.kind)) {
        taskError ??= error;
        return null;
      }
      if (error instanceof ProviderError || error instanceof AgentInputError) {
        failures.push({ conversationId: conversation.id, kind: kindOf(error) });
        return null;
      }
      throw error;
    }
  });
  await recorder.flush();
  if (ctx.signal?.aborted) throw new Error('aborted');
  const extracted = records.filter((r): r is ExtractionRecord => r !== null);
  const output = { extracted: extracted.length, alreadyExtracted: done.size, failed: failures, telemetryLost: recorder.lost };
  await deps.beforeCommit?.(task);
  const pendingError = taskError as ProviderError | null;
  if (pendingError) {
    // Keep what succeeded; the retry (or a later run) skips those conversations.
    await writeUnderLease(prisma, task, workerId, (tx) => writeExtractions(tx, task, input.taxonomyVersionId, extracted));
    if (pendingError.kind === 'budget_exceeded') {
      return failed(failTask(prisma, task, workerId, { retryable: false, code: 'budget_exceeded', message: 'The run budget ran out before every conversation was analysed.', output }));
    }
    const retryable = pendingError.retryable;
    return failed(failTask(prisma, task, workerId, { retryable, code: pendingError.kind, message: retryable ? 'The model provider failed; the task will be retried.' : 'The model provider refused the request.', output }));
  }
  await completeTask(prisma, task, workerId, async (tx) => {
    await writeExtractions(tx, task, input.taxonomyVersionId, extracted);
    return { output };
  });
  return 'succeeded';
}
