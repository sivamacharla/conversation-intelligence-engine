import type { Prisma, PrismaClient } from '@prisma/client';
import { isRetryableTransactionError } from '../ingestion-sink';

/** Runs `fn` in a transaction, retrying deadlocks and serialization failures (bounded, with jitter). */
export async function withTxRetry<T>(prisma: PrismaClient, fn: (tx: Prisma.TransactionClient) => Promise<T>, options: { attempts?: number; timeoutMs?: number } = {}): Promise<T> {
  const attempts = options.attempts ?? 5;
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(fn, { timeout: options.timeoutMs ?? 30_000, maxWait: 10_000 });
    } catch (error) {
      if (attempt >= attempts || !isRetryableTransactionError(error)) throw error;
      await new Promise((r) => setTimeout(r, Math.random() * 25 * 2 ** attempt));
    }
  }
}

/** Every analysis transaction locks the run row first, so all writers take locks in the same order. */
export async function lockRun(tx: Prisma.TransactionClient, organizationId: string, runId: string): Promise<{ status: string } | null> {
  const rows = await tx.$queryRaw<Array<{ status: string }>>`
    SELECT status::text AS status FROM agent_runs WHERE id = ${runId}::uuid AND organization_id = ${organizationId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}
