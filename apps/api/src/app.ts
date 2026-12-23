import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { startReconciler, type PrismaClient } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger, isSafeRequestId, newRequestId, RequestMetrics, toSafeErrorLog, type Logger } from '@cie/observability';
import { createStore, type ObjectStore } from '@cie/storage';
import { Redis } from 'ioredis';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { authPlugin, CLIENT_HEADER } from './auth';
import type { AppConfig } from './config';
import { registerErrorHandling } from './errors';
import { accountRoutes, memberRoutes } from './routes/accounts';
import { actionRoutes } from './routes/actions';
import { analysisRoutes } from './routes/analysis';
import { authRoutes } from './routes/auth';
import { chatRoutes } from './routes/chat';
import { conversationRoutes } from './routes/conversations';
import { feedbackRoutes } from './routes/feedback';
import { healthRoutes } from './routes/health';
import { intelligenceRoutes } from './routes/intelligence';
import { ingestionRoutes } from './routes/ingestion';
import { ingestionJobRoutes } from './routes/ingestion-jobs';
import { opsRoutes } from './routes/ops';
import { privacyRoutes } from './routes/privacy';
import { usageRoutes } from './routes/usage';
import { registerTracing } from './tracing';

export interface AppDeps {
  config: AppConfig;
  prisma: PrismaClient;
  logger?: Logger;
  /** Defaults to the configured storage. */
  store?: ObjectStore;
}

export async function buildApp({ config, prisma, logger, store: injectedStore }: AppDeps): Promise<FastifyInstance> {
  const store = injectedStore ?? createStore(config.storage);
  const log: FastifyBaseLogger = logger ?? createLogger({ name: 'cie-api', level: config.logLevel, scrub: scrubPii });
  const app = Fastify({
    loggerInstance: log,
    // Fastify's built-in request log includes the full URL (query strings can hold search text).
    // A single privacy-safe line per request is written in onResponse instead.
    disableRequestLogging: true,
    requestIdHeader: false,
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && isSafeRequestId(incoming) ? incoming : newRequestId();
    },
    // Client addresses come from X-Forwarded-For only when the proxies in front are named.
    trustProxy: typeof config.trustProxy === 'number' ? (_address: string, hop: number) => hop < (config.trustProxy as number) : config.trustProxy,
    bodyLimit: 64 * 1024,
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  const metrics = new RequestMetrics();
  registerTracing(app, metrics);
  app.addHook('onResponse', async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        route: request.routeOptions.url ?? 'unmatched',
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
        org: request.auth?.organizationSlug,
      },
      'request completed',
    );
  });

  registerErrorHandling(app);

  await app.register(helmet, { contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } } });
  await app.register(cors, {
    origin: (origin, cb) => cb(null, !origin || config.webOrigins.includes(origin)),
    credentials: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['content-type', 'authorization', 'idempotency-key', 'x-request-id', 'traceparent', CLIENT_HEADER],
    exposedHeaders: ['x-request-id', 'retry-after'],
    maxAge: 600,
  });
  // With Redis the counters are shared by every API process; without it (local use) they are per process.
  const redis = config.redisUrl && config.nodeEnv !== 'test' ? new Redis(config.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 2_000 }) : null;
  redis?.on('error', (error: Error) => log.warn({ err: { name: error.name } }, 'rate limit store unavailable'));
  if (redis) {
    app.addHook('onClose', () => void redis.disconnect());
    // Requests before the connection is up would not be counted, so startup waits for it, briefly.
    await Promise.race([new Promise((r) => redis.once('ready', r)), new Promise((r) => setTimeout(r, 2_000).unref())]);
  }
  await app.register(rateLimit, {
    global: true,
    // If Redis is down requests are still served: account lockout is in PostgreSQL and does not depend on it.
    ...(redis ? { redis, nameSpace: 'cie-rl:', skipOnError: true } : {}),
    max: config.rateLimit.globalPerMin,
    timeWindow: '1 minute',
    errorResponseBuilder: (request, context) => ({
      statusCode: 429,
      error: {
        code: 'rate_limited',
        message: `Too many requests. Retry in ${Math.ceil(context.ttl / 1000)}s.`,
        requestId: request.id,
      },
    }),
  });
  await app.register(cookie);
  await app.register(multipart, {
    limits: {
      // One byte over the pipeline limit, so the pipeline's own size check fires first and the
      // batch is recorded as failed with a clear error instead of being silently truncated.
      fileSize: config.ingest.maxUploadBytes + 1,
      files: 1,
      fields: 4,
      parts: 5,
      fieldSize: 1024,
      headerPairs: 50,
    },
  });
  await app.register(authPlugin, { prisma, policy: config.sessionPolicy });

  await app.register(healthRoutes, { prisma, store });
  await app.register(authRoutes, { prisma, config });
  if (!config.demoLoginEnabled) await app.register(accountRoutes, { prisma, config });
  await app.register(memberRoutes, { prisma });
  await app.register(privacyRoutes, { prisma, config, store });
  await app.register(ingestionRoutes, { prisma, config });
  await app.register(ingestionJobRoutes, { prisma, config, store });
  await app.register(conversationRoutes, { prisma });
  await app.register(analysisRoutes, { prisma, config });
  await app.register(intelligenceRoutes, { prisma });
  await app.register(chatRoutes, { prisma, config });
  await app.register(actionRoutes, { prisma, config });
  await app.register(feedbackRoutes, { prisma });
  await app.register(opsRoutes, { prisma, metrics });
  await app.register(usageRoutes, { prisma });

  // Durable recovery (D2): batches whose ingesting process stopped are failed once their lease runs
  // out, at startup and then periodically, so none stays "processing" forever.
  let reconciler: { stop: () => Promise<void> } | null = null;
  app.addHook('onReady', (done) => {
    reconciler = startReconciler(prisma, {
      leaseMs: config.ingestLeaseMs,
      intervalMs: Math.max(1_000, Math.floor(config.ingestLeaseMs / 2)),
      onReconciled: (ids) => app.log.warn({ count: ids.length }, 'failed interrupted ingestion batches'),
      onError: (error) => app.log.warn({ err: toSafeErrorLog(error) }, 'batch reconciler failed'),
    });
    done();
  });
  app.addHook('onClose', async () => {
    await reconciler?.stop();
  });

  return app;
}
