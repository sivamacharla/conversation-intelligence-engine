import { createPrismaClient } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import { providerConfigFromEnv } from '@cie/providers';
import { drainTasks } from './drain';

// Local helper: process every pending analysis task once, without Redis.
const logger = createLogger({ name: 'cie-drain', level: process.env.LOG_LEVEL ?? 'info', scrub: scrubPii });
const prisma = createPrismaClient(process.env.DATABASE_URL);
try {
  const outcomes = await drainTasks({ prisma, logger, providerConfig: providerConfigFromEnv() });
  const counts = outcomes.reduce<Record<string, number>>((acc, o) => ((acc[o] = (acc[o] ?? 0) + 1), acc), {});
  logger.info({ counts }, 'drain finished');
} finally {
  await prisma.$disconnect();
}
