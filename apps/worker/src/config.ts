import { providerConfigFromEnv, type ProviderConfig } from '@cie/providers';
import { z } from 'zod';

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().url().default('redis://127.0.0.1:6390'),
  /** Namespaces every BullMQ key, so several environments can share one Redis safely. */
  QUEUE_PREFIX: z.string().regex(/^[a-z0-9:_-]{1,64}$/).default('cie'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  TASK_LEASE_MS: z.coerce.number().int().min(5_000).max(600_000).default(60_000),
  HEARTBEAT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  RELAY_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(500),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1_000).max(600_000).default(15_000),
  ORPHAN_AFTER_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(120_000),
  SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).max(300_000).default(30_000),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(60_000),
  LLM_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(6).default(3),
  /** Conversations extracted at once inside one task. */
  EXTRACTION_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(4),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export interface WorkerConfig extends z.infer<typeof Env> {
  provider: ProviderConfig;
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // Name the variables, never their values.
    throw new Error(`Invalid worker configuration: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  }
  if (parsed.data.HEARTBEAT_MS * 2 > parsed.data.TASK_LEASE_MS) throw new Error('HEARTBEAT_MS must be at most half of TASK_LEASE_MS');
  return { ...parsed.data, provider: providerConfigFromEnv(env) };
}
