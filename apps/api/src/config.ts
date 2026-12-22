import { DEFAULT_LIMITS, type IngestionLimits } from '@cie/ingestion';
import { describeProvider, providerConfigFromEnv, type ProviderConfig } from '@cie/providers';
import { z } from 'zod';

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4010),
  WEB_ORIGINS: z.string().default('http://localhost:5190,http://127.0.0.1:5190'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SESSION_TTL_HOURS: z.coerce.number().min(1).max(168).default(12),
  // Secure default: off unless explicitly enabled.
  DEMO_LOGIN_ENABLED: z.enum(['true', 'false']).default('false'),
  INGEST_MAX_UPLOAD_BYTES: z.coerce.number().int().min(1024).max(200 * 1024 * 1024).default(DEFAULT_LIMITS.maxUploadBytes),
  INGEST_MAX_ROWS: z.coerce.number().int().min(1).max(200_000).default(DEFAULT_LIMITS.maxRows),
  // A running batch whose heartbeat is older than this is failed as interrupted (and can then be resumed).
  INGEST_LEASE_SECONDS: z.coerce.number().int().min(2).max(3600).default(30),
  // How long a request whose Idempotency-Key belongs to a running upload waits for it before a 409.
  INGEST_IDEMPOTENCY_WAIT_MS: z.coerce.number().int().min(0).max(60_000).default(5_000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100_000).default(300),
  RATE_LIMIT_UPLOADS_PER_MIN: z.coerce.number().int().min(1).max(100_000).default(10),
  RATE_LIMIT_LOGINS_PER_MIN: z.coerce.number().int().min(1).max(100_000).default(20),
  RATE_LIMIT_ANALYSIS_RUNS_PER_MIN: z.coerce.number().int().min(1).max(10_000).default(10),
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  databaseUrl: string;
  host: string;
  port: number;
  webOrigins: string[];
  logLevel: string;
  sessionTtlMs: number;
  demoLoginEnabled: boolean;
  ingest: IngestionLimits;
  ingestLeaseMs: number;
  idempotencyWaitMs: number;
  rateLimit: { globalPerMin: number; uploadsPerMin: number; loginsPerMin: number; analysisRunsPerMin: number };
  /** The provider new analysis runs are created for. The API never calls it; workers do. */
  llmProvider: ProviderConfig['provider'];
  llm: { provider: ProviderConfig['provider']; model: string };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = Env.safeParse(env);
  const problems = parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  let llm: ProviderConfig | null = null;
  try {
    llm = providerConfigFromEnv(env);
  } catch (error) {
    // The provider check names missing variables only (never values); a Zod failure is summarised by path.
    problems.push(error instanceof z.ZodError ? `LLM_PROVIDER: ${error.issues.map((i) => i.path.join('.')).join(', ')} invalid` : (error as Error).message);
  }
  if (!parsed.success || !llm) {
    // Report which variables are wrong, never their values.
    throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
  const e = parsed.data;
  const demoLoginEnabled = e.DEMO_LOGIN_ENABLED === 'true';
  if (demoLoginEnabled && e.NODE_ENV === 'production') {
    throw new Error('Invalid configuration: DEMO_LOGIN_ENABLED must not be true when NODE_ENV=production');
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
    ingest: { ...DEFAULT_LIMITS, maxUploadBytes: e.INGEST_MAX_UPLOAD_BYTES, maxRows: e.INGEST_MAX_ROWS },
    ingestLeaseMs: e.INGEST_LEASE_SECONDS * 1000,
    idempotencyWaitMs: e.INGEST_IDEMPOTENCY_WAIT_MS,
    rateLimit: { globalPerMin: e.RATE_LIMIT_MAX, uploadsPerMin: e.RATE_LIMIT_UPLOADS_PER_MIN, loginsPerMin: e.RATE_LIMIT_LOGINS_PER_MIN, analysisRunsPerMin: e.RATE_LIMIT_ANALYSIS_RUNS_PER_MIN },
    llmProvider: llm.provider,
    llm: describeProvider(llm),
  };
}
