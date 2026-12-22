import { mockHandlers } from '@cie/agents';
import type { PrismaClient } from '@cie/db';
import { createProvider, type LlmProvider, type ProviderConfig } from '@cie/providers';
import type { Logger } from 'pino';
import { runTask, type TaskOutcome } from './runner';

export interface DrainOptions {
  prisma: PrismaClient;
  logger: Logger;
  provider?: LlmProvider;
  providerConfig?: ProviderConfig;
  runId?: string;
  /** Safety bound on tasks processed in one call. */
  maxTasks?: number;
}

/**
 * Runs pending tasks one at a time in this process, without Redis: for tests and for trying the
 * workflow locally. It uses the same claim, fencing and commit path as the queue worker. Retry
 * delays are not waited for; a task that is retried later is left pending.
 */
export async function drainTasks(options: DrainOptions): Promise<TaskOutcome[]> {
  const provider = options.provider ?? createProvider(options.providerConfig ?? { provider: 'mock' }, { handlers: mockHandlers });
  const shutdown = new AbortController();
  const outcomes: TaskOutcome[] = [];
  const max = options.maxTasks ?? 1_000;
  const tried = new Set<string>();
  while (outcomes.length < max) {
    const task = await options.prisma.agentTask.findFirst({
      where: { status: 'pending', id: { notIn: [...tried] }, ...(options.runId ? { runId: options.runId } : {}) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, organizationId: true, runId: true },
    });
    if (!task) break;
    tried.add(task.id);
    outcomes.push(
      await runTask(
        {
          prisma: options.prisma,
          logger: options.logger,
          workerId: `drain:${process.pid}`,
          provider,
          leaseMs: 60_000,
          heartbeatMs: 15_000,
          llmTimeoutMs: 60_000,
          llmMaxAttempts: 3,
          extractionConcurrency: 4,
          shutdown: shutdown.signal,
        },
        { organizationId: task.organizationId, taskId: task.id, runId: task.runId },
      ),
    );
  }
  return outcomes;
}
