import type { PrismaClient } from '@prisma/client';

export interface OutboxRow {
  id: string;
  organizationId: string;
  topic: string;
  payload: unknown;
}

/** An event no retry can publish: an unknown topic or a payload that does not parse. The relay sets it aside. */
export class PoisonEventError extends Error {
  constructor(reason: string) {
    super(`cannot be published: ${reason}`);
    this.name = 'PoisonEventError';
  }
}

/**
 * Publishes due outbox events. Rows are locked with SKIP LOCKED, so several relays can run at once
 * without publishing the same row concurrently; an event is marked published only after `publish`
 * resolves. A crash between publishing and committing republishes the event: delivery is at least
 * once, and consumers deduplicate (the queue by job ID, the worker by compare-and-set claims).
 */
export async function relayOutbox(prisma: PrismaClient, publish: (event: OutboxRow) => Promise<void>, limit = 100): Promise<{ published: number; failed: number }> {
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string; organization_id: string; topic: string; payload: unknown; attempts: number }>>`
        SELECT id, organization_id, topic, payload, attempts FROM outbox_events
        WHERE published_at IS NULL AND dead_lettered_at IS NULL AND available_at <= now()
        ORDER BY available_at, id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED`;
      const published: string[] = [];
      let failed = 0;
      for (const row of rows) {
        try {
          await publish({ id: row.id, organizationId: row.organization_id, topic: row.topic, payload: row.payload });
          published.push(row.id);
        } catch (error) {
          failed++;
          const name = error instanceof Error ? error.name : 'Error';
          if (error instanceof PoisonEventError) {
            await tx.outboxEvent.update({ where: { id: row.id }, data: { attempts: { increment: 1 }, deadLetteredAt: new Date(), lastError: error.message.slice(0, 200) } });
            continue;
          }
          // Not this event's fault (the queue is unreachable): keep it, and back off so that a long
          // outage does not turn into a tight loop. The first retries stay quick.
          await tx.outboxEvent.update({ where: { id: row.id }, data: { attempts: { increment: 1 }, lastError: `publish failed (${name})`.slice(0, 200), availableAt: new Date(Date.now() + Math.min(30_000, 250 * 2 ** Math.min(10, row.attempts))) } });
        }
      }
      if (published.length) await tx.outboxEvent.updateMany({ where: { id: { in: published } }, data: { publishedAt: new Date(), attempts: { increment: 1 } } });
      return { published: published.length, failed };
    },
    { timeout: 60_000, maxWait: 10_000 },
  );
}

/** Deletes published events older than `olderThanMs` (they are kept a while for debugging). */
export async function pruneOutbox(prisma: PrismaClient, olderThanMs = 7 * 24 * 3_600_000): Promise<number> {
  const result = await prisma.outboxEvent.deleteMany({ where: { publishedAt: { lt: new Date(Date.now() - olderThanMs) } } });
  return result.count;
}
