import { Prisma, PrismaClient } from '@prisma/client';

export { Prisma, PrismaClient };
export type Db = PrismaClient | Prisma.TransactionClient;

export type PrismaLogHandler = (level: 'warn' | 'error', message: string, target: string) => void;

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
    client.$on('warn', (e) => onLog('warn', e.message, e.target));
    client.$on('error', (e) => onLog('error', e.message, e.target));
  }
  return client;
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
