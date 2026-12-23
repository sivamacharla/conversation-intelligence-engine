import { createPrismaClient } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger, initTracing } from '@cie/observability';
import { buildApp } from './app';
import { loadConfig } from './config';
import { metricsOf } from './paid-calls';

async function main() {
  const config = loadConfig();
  const tracing = initTracing({ serviceName: 'cie-api', endpoint: config.otelEndpoint });
  const logger = createLogger({ name: 'cie-api', level: config.logLevel, scrub: scrubPii });
  // Only a fixed category, the engine target and an allowlisted SQLSTATE are logged (N10).
  const prisma = createPrismaClient(config.databaseUrl, (level, category, target, sqlState) =>
    logger[level]({ target, category, ...(sqlState ? { sqlState } : {}) }, 'prisma event'),
  );

  const app = await buildApp({ config, prisma, logger });
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'shutting down');
    await app.close();
    metricsOf(config).stop();
    await tracing.shutdown();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // Started now, so that totals of zero are there before the first model call.
  metricsOf(config);
  await app.listen({ host: config.host, port: config.port });
  logger.info(
    { host: config.host, port: config.port, demoLogin: config.demoLoginEnabled, llmProvider: config.llmProvider, tracing: tracing.enabled },
    'api listening',
  );
}

main().catch((error: unknown) => {
  // Configuration errors name variables, never their values.
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
