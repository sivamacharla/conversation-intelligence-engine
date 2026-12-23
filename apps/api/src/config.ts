import { setVariables } from '@cie/contracts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { storageConfigFromEnv, type StorageConfig } from '@cie/storage';
import { DEFAULT_LIMITS, type IngestionLimits } from '@cie/ingestion';
import { describeProvider, pricesFromEnv, providerConfigFromEnv, type PriceTable, type ProviderConfig } from '@cie/providers';
import type { SessionPolicy } from '@cie/db';
import { z } from 'zod';

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4010),
  WEB_ORIGINS: z.string().default('http://localhost:5190,http://127.0.0.1:5190'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SESSION_TTL_HOURS: z.coerce.number().min(1).max(168).default(12),
  /** A session unused for this long ends, even before SESSION_TTL_HOURS. */
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(1).max(10_080).default(120),
  /** Shares rate limits between API processes. Required in production. */
  REDIS_URL: z.url().optional(),
  /** Proxies in front of the API whose X-Forwarded-For is trusted, as a hop count or CIDR list. Off by default. */
  TRUST_PROXY: z.string().regex(/^(\d{1,2}|[0-9a-fA-F.:/,\s]+)$/).optional(),
  // Secure default: off unless explicitly enabled.
  DEMO_LOGIN_ENABLED: z.enum(['true', 'false']).default('false'),
  INGEST_MAX_UPLOAD_BYTES: z.coerce.number().int().min(1024).max(200 * 1024 * 1024).default(DEFAULT_LIMITS.maxUploadBytes),
  INGEST_MAX_ROWS: z.coerce.number().int().min(1).max(200_000).default(DEFAULT_LIMITS.maxRows),
  // A running batch whose heartbeat is older than this is failed as interrupted (and can then be resumed).
  INGEST_LEASE_SECONDS: z.coerce.number().int().min(2).max(3600).default(30),
  // How long a request whose Idempotency-Key belongs to a running upload waits for it before a 409.
  INGEST_IDEMPOTENCY_WAIT_MS: z.coerce.number().int().min(0).max(60_000).default(5_000),
  AUDIO_MAX_UPLOAD_BYTES: z.coerce.number().int().min(1_024).max(500 * 1024 * 1024).default(50 * 1024 * 1024),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.string().url().optional(),
  /** "emf" writes service metrics to the log, where CloudWatch picks them up. */
  METRICS: z.enum(['off', 'emf']).default('off'),
  METRICS_ENVIRONMENT: z.string().regex(/^[a-z0-9-]{1,32}$/).default('local'),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100_000).default(300),
  RATE_LIMIT_UPLOADS_PER_MIN: z.coerce.number().int().min(1).max(100_000).default(10),
  RATE_LIMIT_LOGINS_PER_MIN: z.coerce.number().int().min(1).max(100_000).default(20),
  RATE_LIMIT_ANALYSIS_RUNS_PER_MIN: z.coerce.number().int().min(1).max(10_000).default(10),
  RATE_LIMIT_CHAT_PER_MIN: z.coerce.number().int().min(1).max(10_000).default(20),
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  databaseUrl: string;
  host: string;
  port: number;
  webOrigins: string[];
  logLevel: string;
  sessionTtlMs: number;
  sessionPolicy: SessionPolicy;
  /** Demo mode (local only) and password accounts are exclusive: exactly one is on. */
  demoLoginEnabled: boolean;
  redisUrl: string | undefined;
  trustProxy: false | number | string[];
  ingest: IngestionLimits;
  ingestLeaseMs: number;
  /** Where uploads wait for a worker (STORAGE_DRIVER and its settings). */
  storage: StorageConfig;
  audioMaxBytes: number;
  otelEndpoint: string | undefined;
  /** The environment's name when service metrics are written to the log, otherwise null. */
  metricsEnvironment: string | null;
  idempotencyWaitMs: number;
  rateLimit: { globalPerMin: number; uploadsPerMin: number; loginsPerMin: number; analysisRunsPerMin: number; chatPerMin: number };
  /** The provider new analysis runs are created for (workers call it) and that the chat calls. */
  llmProvider: ProviderConfig['provider'];
  /** Full provider configuration, used only by the chat route. Never logged or returned. */
  providerConfig: ProviderConfig;
  llm: { provider: ProviderConfig['provider']; model: string };
  /** Configured model prices (LLM_PRICES); a run may set a cost limit only for a priced model. */
  prices: PriceTable;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = Env.safeParse(setVariables(env));
  const problems = parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  let llm: ProviderConfig | null = null;
  let prices: PriceTable = {};
  let storage: StorageConfig | null = null;
  try {
    storage = storageConfigFromEnv(env, resolve(join(tmpdir(), 'cie-uploads')));
  } catch (error) {
    problems.push((error as Error).message);
  }
  try {
    prices = pricesFromEnv(env);
  } catch (error) {
    problems.push((error as Error).message);
  }
  try {
    llm = providerConfigFromEnv(env);
  } catch (error) {
    // The provider check names missing variables only (never values); a Zod failure is summarised by path.
    problems.push(error instanceof z.ZodError ? `LLM_PROVIDER: ${error.issues.map((i) => i.path.join('.')).join(', ')} invalid` : (error as Error).message);
  }
  if (!parsed.success || !llm || !storage || problems.length > 0) {
    // Report which variables are wrong, never their values. Any problem stops startup (fail closed).
    throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
  const e = parsed.data;
  const demoLoginEnabled = e.DEMO_LOGIN_ENABLED === 'true';
  if (demoLoginEnabled && e.NODE_ENV === 'production') {
    throw new Error('Invalid configuration: DEMO_LOGIN_ENABLED must not be true when NODE_ENV=production');
  }
  if (e.NODE_ENV === 'production') {
    // Settings that are harmless on a laptop and unsafe on a server stop startup instead of being assumed.
    const unsafe = [
      ...(e.WEB_ORIGINS.split(',').some((o) => !o.trim().startsWith('https://')) ? ['WEB_ORIGINS must list https origins only'] : []),
      ...(e.REDIS_URL ? [] : ['REDIS_URL is required so that rate limits hold across processes']),
      ...(storage.driver === 's3' || storage.explicit ? [] : ['STORAGE_DRIVER=s3 or INGEST_STORAGE_DIR is required (storage shared with the workers)']),
      ...(storage.driver === 's3' && storage.endpoint && !storage.endpoint.startsWith('https://') ? ['S3_ENDPOINT must be https'] : []),
      ...(/cie_local_dev_only/.test(e.DATABASE_URL) ? ['DATABASE_URL uses the local development password'] : []),
    ];
    if (unsafe.length) throw new Error(`Invalid production configuration: ${unsafe.join('; ')}`);
  }
  return {
    nodeEnv: e.NODE_ENV,
    databaseUrl: e.DATABASE_URL,
    host: e.API_HOST,
    port: e.API_PORT,
    webOrigins: e.WEB_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean),
    logLevel: e.LOG_LEVEL,
    sessionTtlMs: e.SESSION_TTL_HOURS * 3_600_000,
    demoLoginEnabled,
    sessionPolicy: { allowDemo: demoLoginEnabled, idleMs: e.SESSION_IDLE_MINUTES * 60_000 },
    redisUrl: e.REDIS_URL,
    trustProxy: e.TRUST_PROXY === undefined ? false : /^\d+$/.test(e.TRUST_PROXY) ? Number(e.TRUST_PROXY) : e.TRUST_PROXY.split(',').map((x) => x.trim()).filter(Boolean),
    ingest: { ...DEFAULT_LIMITS, maxUploadBytes: e.INGEST_MAX_UPLOAD_BYTES, maxRows: e.INGEST_MAX_ROWS },
    ingestLeaseMs: e.INGEST_LEASE_SECONDS * 1000,
    storage,
    audioMaxBytes: e.AUDIO_MAX_UPLOAD_BYTES,
    otelEndpoint: e.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
    metricsEnvironment: e.METRICS === 'emf' ? e.METRICS_ENVIRONMENT : null,
    idempotencyWaitMs: e.INGEST_IDEMPOTENCY_WAIT_MS,
    rateLimit: { globalPerMin: e.RATE_LIMIT_MAX, uploadsPerMin: e.RATE_LIMIT_UPLOADS_PER_MIN, loginsPerMin: e.RATE_LIMIT_LOGINS_PER_MIN, analysisRunsPerMin: e.RATE_LIMIT_ANALYSIS_RUNS_PER_MIN, chatPerMin: e.RATE_LIMIT_CHAT_PER_MIN },
    llmProvider: llm.provider,
    llm: describeProvider(llm),
    providerConfig: llm,
    prices,
  };
}
