import { ACTION_TOPIC, INGESTION_TOPIC, TASK_TOPIC, type OutboxRow } from '@cie/db';
import { Queue, type ConnectionOptions } from 'bullmq';
import { z } from 'zod';

export const QUEUE_NAME = 'agent-tasks';

/** W3C traceparent carried from the API request that created the work (absent when tracing is off). */
const Traceparent = z.string().regex(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/).optional();

export const TaskJob = z.object({ organizationId: z.uuid(), taskId: z.uuid(), runId: z.uuid(), traceparent: Traceparent }).strict();
export type TaskJob = z.infer<typeof TaskJob>;

/** Execute an approved action (mock systems only). */
export const ActionJob = z.object({ organizationId: z.uuid(), proposalId: z.uuid(), traceparent: Traceparent }).strict();
export type ActionJob = z.infer<typeof ActionJob>;

/** Ingest an upload the API stored. */
export const IngestionJobMessage = z.object({ organizationId: z.uuid(), jobId: z.uuid(), traceparent: Traceparent }).strict();
export type IngestionJobMessage = z.infer<typeof IngestionJobMessage>;

const withTrace = (payload: unknown) => {
  const t = z.object({ traceparent: Traceparent }).safeParse(payload);
  return t.success && t.data.traceparent ? { traceparent: t.data.traceparent } : {};
};

/** BullMQ connection options from a redis:// or rediss:// URL. Credentials stay in this object only. */
export function redisConnection(url: string): ConnectionOptions {
  const u = new URL(url);
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') throw new Error('REDIS_URL must use redis:// or rediss://');
  return {
    host: u.hostname,
    port: u.port ? Number(u.port) : 6379,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.pathname.length > 1 ? { db: Number(u.pathname.slice(1)) } : {}),
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
    // Required by BullMQ workers: commands wait for a reconnect instead of failing.
    maxRetriesPerRequest: null,
  };
}

export function createTaskQueue(connection: ConnectionOptions, prefix: string): Queue {
  return new Queue(QUEUE_NAME, {
    connection,
    prefix,
    defaultJobOptions: {
      // Retries, delays and dead-lettering are decided in the database, not by the queue.
      attempts: 1,
      removeOnComplete: { count: 2_000, age: 24 * 3_600 },
      removeOnFail: { count: 5_000 },
    },
  });
}

/** Publishes one outbox event. The job ID is the event ID, so republishing the same event is a no-op. */
export async function publishEvent(queue: Queue, event: OutboxRow): Promise<void> {
  if (event.topic === INGESTION_TOPIC) {
    const { jobId } = z.object({ jobId: z.uuid() }).parse(event.payload);
    const job: IngestionJobMessage = { organizationId: event.organizationId, jobId, ...withTrace(event.payload) };
    await queue.add('ingestion', job, { jobId: event.id });
    return;
  }
  if (event.topic === ACTION_TOPIC) {
    const { proposalId } = z.object({ proposalId: z.uuid() }).parse(event.payload);
    const job: ActionJob = { organizationId: event.organizationId, proposalId, ...withTrace(event.payload) };
    await queue.add('action', job, { jobId: event.id });
    return;
  }
  if (event.topic !== TASK_TOPIC) throw new Error('unknown outbox topic');
  const payload = z.object({ taskId: z.uuid(), runId: z.uuid() }).parse(event.payload);
  const job: TaskJob = { organizationId: event.organizationId, taskId: payload.taskId, runId: payload.runId, ...withTrace(event.payload) };
  await queue.add('task', job, { jobId: event.id });
}
