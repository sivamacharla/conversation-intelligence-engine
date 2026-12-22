import { createPrismaClient } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import { buildApp } from './app';
import { loadConfig } from './config';

async function main() {
  const config = loadConfig();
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
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
  logger.info(
    { host: config.host, port: config.port, demoLogin: config.demoLoginEnabled, llmProvider: config.llmProvider },
    'api listening',
  );
}

main().catch((error: unknown) => {
  // Configuration errors name variables, never their values.
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
