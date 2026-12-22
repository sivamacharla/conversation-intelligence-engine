/** One worker process for the benchmark; reports its CPU time and memory to the parent. */
import { mockHandlers } from '@cie/agents';
import { createPrismaClient } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import { MockProvider, type GenerateRequest, type LlmProvider } from '@cie/providers';
import { loadWorkerConfig } from '../src/config';
import { redisConnection } from '../src/queue';
import { startWorker } from '../src/worker';

const config = loadWorkerConfig();
const mock = new MockProvider({ handlers: mockHandlers });
const slow = Number(process.env.BENCH_SLOW_MS ?? 0);
const provider: LlmProvider = slow
  ? { name: mock.name, model: mock.model, generate: async <T>(r: GenerateRequest<T>) => (await new Promise((done) => setTimeout(done, slow)), mock.generate(r)) }
  : mock;
await startWorker({ config, prisma: createPrismaClient(config.DATABASE_URL), logger: createLogger({ name: 'bench-worker', level: 'silent', scrub: scrubPii }), connection: redisConnection(config.REDIS_URL), provider });
setInterval(() => {
  const cpu = process.cpuUsage();
  process.send?.({ cpuMs: (cpu.user + cpu.system) / 1_000, rssMb: Math.round(process.memoryUsage().rss / 1_048_576) });
}, 250);
process.on('disconnect', () => process.exit(0));
