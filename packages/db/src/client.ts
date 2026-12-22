import { sqlStateOf, toSafeLogMessage } from '@cie/observability';
import { Prisma, PrismaClient } from '@prisma/client';

export { Prisma, PrismaClient };
export type Db = PrismaClient | Prisma.TransactionClient;

/** `category` is one of DRIVER_MESSAGE_CATEGORIES (never the message text); `sqlState` is set when an allowlisted code was found. */
export type PrismaLogHandler = (level: 'warn' | 'error', category: string, target: string, sqlState?: string) => void;

/** Prisma only logs warnings and errors; query logging stays off so parameters never reach logs. */
export function createPrismaClient(databaseUrl?: string, onLog?: PrismaLogHandler): PrismaClient {
  const client = new PrismaClient({
    ...(databaseUrl ? { datasourceUrl: databaseUrl } : {}),
    log: [
      { level: 'warn', emit: 'event' },
      { level: 'error', emit: 'event' },
    ],
  });
  if (onLog) {
    // Engine messages can quote statement arguments and failing rows, so only a safe summary is passed on.
    client.$on('warn', (e) => onLog('warn', toSafeLogMessage(e.message), e.target, sqlStateOf(e.message)));
    client.$on('error', (e) => onLog('error', toSafeLogMessage(e.message), e.target, sqlStateOf(e.message)));
  }
  return client;
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
