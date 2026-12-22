import { createServer } from 'node:http';
import { createPrismaClient } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger, initTracing } from '@cie/observability';
import { loadWorkerConfig } from './config';
import { redisConnection } from './queue';
import { startWorker } from './worker';

const config = loadWorkerConfig();
const tracing = initTracing({ serviceName: 'cie-worker', endpoint: config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT });
const logger = createLogger({ name: 'cie-worker', level: config.LOG_LEVEL, scrub: scrubPii });
const prisma = createPrismaClient(config.DATABASE_URL, (level, category, target, sqlState) => logger[level]({ target, category, sqlState }, 'prisma event'));

const worker = await startWorker({ config, prisma, logger, connection: redisConnection(config.REDIS_URL) });

const health = config.WORKER_HEALTH_PORT
  ? createServer((_req, res) => {
      const ok = worker.healthy();
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ status: ok ? 'ok' : 'unhealthy' }));
    }).listen(config.WORKER_HEALTH_PORT, '127.0.0.1')
  : null;

let exiting = false;
async function shutdown(signal: string) {
  if (exiting) return;
  exiting = true;
  logger.info({ signal }, 'shutdown requested');
  try {
    health?.close();
    await worker.stop();
    await tracing.shutdown();
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
