import {
  agentRunMachine,
  agentTaskMachine,
  ingestionBatchMachine,
  type AgentRunStatus,
  type AgentTaskStatus,
  type IngestionBatchStatus,
} from '@cie/contracts';
import type { Prisma } from '@prisma/client';
import type { Db } from './client';

interface Target {
  id: string;
  organizationId: string;
}

/**
 * Compare-and-set status updates. The row changes only if it is still in a state from which the
 * transition is legal, so a stale or concurrent writer updates nothing and gets `false` back.
 */
export async function transitionBatch(
  db: Db,
  target: Target,
  to: IngestionBatchStatus,
  data: Omit<Prisma.IngestionBatchUpdateManyMutationInput, 'status'> = {},
): Promise<boolean> {
  const result = await db.ingestionBatch.updateMany({
    where: { ...target, status: { in: ingestionBatchMachine.allowedFrom(to) } },
    data: { ...data, status: to },
  });
  return result.count === 1;
}

export async function transitionRun(
  db: Db,
  target: Target,
  to: AgentRunStatus,
  data: Omit<Prisma.AgentRunUpdateManyMutationInput, 'status'> = {},
): Promise<boolean> {
  const result = await db.agentRun.updateMany({
    where: { ...target, status: { in: agentRunMachine.allowedFrom(to) } },
    data: { ...data, status: to },
  });
  return result.count === 1;
}

export async function transitionTask(
  db: Db,
  target: Target & { leaseOwner?: string },
  to: AgentTaskStatus,
  data: Omit<Prisma.AgentTaskUpdateManyMutationInput, 'status'> = {},
): Promise<boolean> {
  const { leaseOwner, ...where } = target;
  const result = await db.agentTask.updateMany({
    where: { ...where, ...(leaseOwner ? { leaseOwner } : {}), status: { in: agentTaskMachine.allowedFrom(to) } },
    data: { ...data, status: to },
  });
  return result.count === 1;
}
