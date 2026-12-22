import { ingestionBatchMachine } from '@cie/contracts';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { Db } from './client';

/** Stored on a batch whose ingesting process stopped (crash, restart, lost upload). */
export const INTERRUPTED_CODE = 'ingestion_interrupted';
export const INTERRUPTED_MESSAGE =
  'Ingestion stopped before it finished (the server restarted or the upload was interrupted). The counts show the rows committed before it stopped. Upload the same file again with the same Idempotency-Key to finish it.';

interface Target {
  id: string;
  organizationId: string;
}

/**
 * Renews the lease of a running batch. Uses the database clock, as the reconciler does, so the
 * comparison never depends on two hosts agreeing on the time. Returns false if the batch is no
 * longer running (another process already failed it).
 */
export async function touchBatch(db: Db, target: Target): Promise<boolean> {
  const updated = await db.$executeRaw`
    UPDATE "ingestion_batches" SET "heartbeat_at" = now(), "updated_at" = now()
    WHERE "id" = ${target.id}::uuid AND "organization_id" = ${target.organizationId}::uuid AND "status" = 'processing'`;
  return updated === 1;
}

/**
 * Fails every batch that is still `received` or `processing` but whose lease ran out, meaning the
 * process ingesting it stopped. Its counters are left as they are: they were written in the same
 * transactions as the rows, so they already describe exactly what was committed.
 *
 * With `only`, just that batch is checked. Returns the IDs that were failed.
 */
export async function reconcileStaleBatches(prisma: PrismaClient, options: { leaseMs: number; only?: Target }): Promise<string[]> {
  const from = ingestionBatchMachine.allowedFrom('failed');
  const scope = options.only
    ? Prisma.sql`AND "id" = ${options.only.id}::uuid AND "organization_id" = ${options.only.organizationId}::uuid`
    : Prisma.empty;
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE "ingestion_batches"
    SET "status" = 'failed', "error_code" = ${INTERRUPTED_CODE}, "error_message" = ${INTERRUPTED_MESSAGE},
        "completed_at" = now(), "updated_at" = now()
    WHERE "status"::text IN (${Prisma.join(from)})
      AND COALESCE("heartbeat_at", "created_at") < now() - make_interval(secs => ${options.leaseMs / 1000}::double precision)
      ${scope}
    RETURNING "id"::text AS "id"`;
  return rows.map((r) => r.id);
}

/** Runs the reconciler now and then every `intervalMs` until stopped. Errors are passed to `onError`. */
export function startReconciler(
  prisma: PrismaClient,
  options: { leaseMs: number; intervalMs: number; onReconciled?: (ids: string[]) => void; onError?: (error: unknown) => void },
): { stop: () => Promise<void> } {
  let inFlight: Promise<void> | null = null;
  const tick = () => {
    if (inFlight) return;
    inFlight = reconcileStaleBatches(prisma, { leaseMs: options.leaseMs })
      .then((ids) => {
        if (ids.length) options.onReconciled?.(ids);
      })
      .catch((error: unknown) => options.onError?.(error))
      .finally(() => {
        inFlight = null;
      });
  };
  tick();
  const timer = setInterval(tick, options.intervalMs);
  timer.unref();
  // Resolves once a run that is in progress has finished, so a caller can close the client after it.
  return {
    stop: async () => {
      clearInterval(timer);
      await inFlight;
    },
  };
}
