import { randomBytes } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { createAnalysisRun, createPrismaClient, runIngestionBatch, seedDemoTenants, type CreateRunInput, type PrismaClient, type SeededTenant } from '@cie/db';
import { CreateAnalysisRunBody } from '@cie/contracts';
import { generateDataset, toJsonl, type Dataset } from '@cie/evals';
import { DEFAULT_LIMITS, scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import { Redis } from 'ioredis';
import { inject } from 'vitest';
import { loadWorkerConfig, type WorkerConfig } from '../../src/config';
import { redisConnection } from '../../src/queue';
import { startWorker, type RunningWorker, type StartWorkerOptions } from '../../src/worker';

export const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6390';

let prisma: PrismaClient | undefined;
export function db(): PrismaClient {
  prisma ??= createPrismaClient(inject('testDatabaseUrl'));
  return prisma;
}

export async function resetData(): Promise<Record<string, SeededTenant>> {
  const client = db();
  const tables = await client.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await client.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  return seedDemoTenants(client);
}

/** Ingests a seeded synthetic dataset through the real ingestion service. */
export async function ingestSynthetic(tenant: SeededTenant, size: number, seed: number): Promise<{ batchId: string; dataset: Dataset }> {
  const dataset = generateDataset({ size, seed });
  const userId = Object.values(tenant.users)[0]!.userId;
  const result = await runIngestionBatch(db(), {
    organizationId: tenant.organizationId,
    userId,
    fileName: `synthetic-${seed}.jsonl`,
    source: Readable.from([Buffer.from(toJsonl(dataset))]),
    limits: DEFAULT_LIMITS,
  });
  return { batchId: result.batchId, dataset };
}

export async function createRun(tenant: SeededTenant, body: unknown, overrides: Partial<CreateRunInput> = {}): Promise<string> {
  const { runId } = await createAnalysisRun(db(), {
    organizationId: tenant.organizationId,
    userId: Object.values(tenant.users)[0]!.userId,
    idempotencyKey: randomBytes(8).toString('hex'),
    body: CreateAnalysisRunBody.parse(body),
    provider: 'mock',
    model: 'mock-rules-v1',
    ...overrides,
  });
  return runId;
}

export function testConfig(overrides: Record<string, string> = {}): WorkerConfig {
  return loadWorkerConfig({
    NODE_ENV: 'test',
    DATABASE_URL: inject('testDatabaseUrl'),
    REDIS_URL,
    QUEUE_PREFIX: `cie-test-${randomBytes(4).toString('hex')}`,
    WORKER_CONCURRENCY: '2',
    TASK_LEASE_MS: '10000',
    HEARTBEAT_MS: '2000',
    RELAY_INTERVAL_MS: '100',
    RECONCILE_INTERVAL_MS: '600000',
    ORPHAN_AFTER_MS: '600000',
    SHUTDOWN_GRACE_MS: '5000',
    LLM_MAX_ATTEMPTS: '1',
    LLM_PROVIDER: 'mock',
    ...overrides,
  });
}

export interface TestWorker extends RunningWorker {
  logs: string[];
  outcomes: string[];
  config: WorkerConfig;
}

export async function startTestWorker(config: WorkerConfig, options: Partial<StartWorkerOptions> = {}): Promise<TestWorker> {
  const logs: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, cb) {
      logs.push(chunk.toString('utf8'));
      cb();
    },
  });
  const outcomes: string[] = [];
  const logger = createLogger({ name: 'cie-worker-test', level: 'info', scrub: scrubPii, destination });
  const worker = await startWorker({ config, prisma: db(), logger, connection: redisConnection(config.REDIS_URL), onTask: (_job, outcome) => outcomes.push(outcome), ...options });
  return Object.assign(worker, { logs, outcomes, config });
}

/** Deletes only this test's queue keys. */
export async function clearPrefix(prefix: string): Promise<number> {
  const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 });
  await redis.connect();
  let deleted = 0;
  try {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 500);
      cursor = next;
      if (keys.length) deleted += await redis.del(...keys);
    } while (cursor !== '0');
  } finally {
    redis.disconnect();
  }
  return deleted;
}

export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 60_000, everyMs = 200): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export async function runStatus(runId: string): Promise<string> {
  return (await db().agentRun.findUniqueOrThrow({ where: { id: runId }, select: { status: true } })).status;
}

export const waitForRun = (runId: string, timeoutMs = 60_000) =>
  waitFor(`run ${runId} to finish`, async () => {
    const s = await runStatus(runId);
    return s === 'succeeded' || s === 'failed' || s === 'cancelled' ? s : null;
  }, timeoutMs);
