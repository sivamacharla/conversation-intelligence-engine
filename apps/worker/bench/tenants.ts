/**
 * Several organizations at once, and a model that takes its time. Synthetic data, mock model:
 *   pnpm benchmark:tenants [--orgs 4] [--each 500] [--large 2000] [--small 50] [--model-ms 1500] [--out file.json]
 *
 * 1. Equal organizations start together: does each get its share?
 * 2. A small organization starts right after a large one: how long does it wait for the other's work?
 * 3. Every model call takes --model-ms: how far do more workers help when waiting is all they do?
 *
 * Like benchmark.ts it makes its own database next to TEST_DATABASE_URL and drops only that one.
 */
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CreateAnalysisRunBody } from '@cie/contracts';
import { createAnalysisRun, createPrismaClient, runIngestionBatch, type PrismaClient } from '@cie/db';
import { generateDataset, toJsonl } from '@cie/evals';
import { DEFAULT_LIMITS } from '@cie/ingestion';

const { values } = parseArgs({ options: { orgs: { type: 'string', default: '4' }, each: { type: 'string', default: '500' }, large: { type: 'string', default: '2000' }, small: { type: 'string', default: '50' }, 'model-ms': { type: 'string', default: '1500' }, out: { type: 'string' } } });
const int = (v: string, lo: number, hi: number) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`expected a whole number from ${lo} to ${hi}, got ${v}`);
  return n;
};
const [orgs, each, large, small, modelMs] = [int(values.orgs, 2, 20), int(values.each, 50, 5_000), int(values.large, 100, 5_000), int(values.small, 10, 1_000), int(values['model-ms'], 0, 20_000)];
const log = (m: string) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${m}\n`);

const root = fileURLToPath(new URL('../../../', import.meta.url));
const adminUrl = new URL(process.env.TEST_DATABASE_URL ?? '');
if (!adminUrl.pathname.endsWith('_test')) throw new Error('TEST_DATABASE_URL must name a database ending in _test.');
const dbName = `${adminUrl.pathname.slice(1)}_bench_${randomBytes(4).toString('hex')}`;
const dbUrl = new URL(adminUrl);
dbUrl.pathname = `/${dbName}`;
const prefix = `cie-bench-${randomBytes(4).toString('hex')}`;

const children: ChildProcess[] = [];
function startWorkers(count: number, env: Record<string, string> = {}) {
  for (let i = 0; i < count; i++) {
    children.push(fork(fileURLToPath(new URL('./worker-process.ts', import.meta.url)), [], { execArgv: process.execArgv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: dbUrl.toString(), QUEUE_PREFIX: prefix, WORKER_CONCURRENCY: '4', RELAY_INTERVAL_MS: '100', LLM_PROVIDER: 'mock', ...env } }));
  }
}
const stopWorkers = () => Promise.all(children.splice(0).map((c) => new Promise((done) => (c.once('exit', done), c.kill()))));

async function organization(prisma: PrismaClient, name: string, size: number, seed: number) {
  const org = await prisma.organization.create({ data: { name, slug: `${name}-${randomBytes(3).toString('hex')}` } });
  const user = await prisma.user.create({ data: { email: `${name}-${randomBytes(3).toString('hex')}@example.test`, displayName: name } });
  await prisma.membership.create({ data: { organizationId: org.id, userId: user.id, role: 'analyst' } });
  await runIngestionBatch(prisma, { organizationId: org.id, userId: user.id, fileName: `${name}.jsonl`, source: Readable.from([Buffer.from(toJsonl(generateDataset({ size, seed })))]), limits: DEFAULT_LIMITS });
  return { id: org.id, userId: user.id, name };
}
type Org = Awaited<ReturnType<typeof organization>>;

/** One run takes up to 500 conversations, as in the web app; a larger organization starts several at once. */
const PER_RUN = 500;
const start = async (prisma: PrismaClient, org: Org) => {
  const all = (await prisma.conversation.findMany({ where: { organizationId: org.id }, select: { id: true } })).map((c) => c.id);
  const startedAt = performance.now();
  const runIds: string[] = [];
  for (let i = 0; i < all.length; i += PER_RUN) runIds.push(await startRun(prisma, org, all.slice(i, i + PER_RUN)));
  return { org: org.name, runIds, conversations: all.length, startedAt };
};
const startRun = async (prisma: PrismaClient, org: Org, ids: string[]) => {
  const { runId } = await createAnalysisRun(prisma, { organizationId: org.id, userId: org.userId, idempotencyKey: randomBytes(8).toString('hex'), body: CreateAnalysisRunBody.parse({ scope: { conversationIds: ids }, options: { sampleSize: 40 }, budget: { maxRequests: 5_000, maxTokens: 5_000_000 } }), provider: 'mock', model: 'mock-rules-v1' });
  return runId;
};
/** Seconds from an organization's start to the end of its last run. */
async function finish(prisma: PrismaClient, runs: Array<Awaited<ReturnType<typeof start>>>) {
  const done = new Map<string, number>();
  const wanted = runs.flatMap((r) => r.runIds);
  for (const limit = performance.now() + 1_200_000; done.size < wanted.length; await new Promise((r) => setTimeout(r, 100))) {
    if (performance.now() > limit) throw new Error('timed out');
    for (const r of await prisma.agentRun.findMany({ where: { id: { in: wanted }, status: { notIn: ['queued', 'running'] } }, select: { id: true, status: true } })) {
      if (r.status !== 'succeeded') throw new Error(`a run ended as ${r.status}`);
      if (!done.has(r.id)) done.set(r.id, performance.now());
    }
  }
  return runs.map((r) => ({ org: r.org, conversations: r.conversations, seconds: Math.round((Math.max(...r.runIds.map((id) => done.get(id)!)) - r.startedAt) / 100) / 10 }));
}

async function main(prisma: PrismaClient) {
  log(`${orgs} organizations with ${each} conversations each`);
  const equal: Org[] = [];
  for (let i = 0; i < orgs; i++) equal.push(await organization(prisma, `equal-${i + 1}`, each, 9_000 + i));
  await prisma.$executeRawUnsafe('ANALYZE');
  startWorkers(2);
  const t = performance.now();
  const together = await finish(prisma, await Promise.all(equal.map((o) => start(prisma, o))));
  const togetherSeconds = (performance.now() - t) / 1_000;
  // Every result belongs to a conversation of the same organization, whatever ran beside it.
  const [crossed] = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM extractions e JOIN conversations c ON c.id = e.conversation_id WHERE c.organization_id <> e.organization_id`;

  log(`a small organization (${small}) after a large one (${large})`);
  const big = await organization(prisma, 'large', large, 9_100);
  const little = await organization(prisma, 'small', small, 9_200);
  const alone = await organization(prisma, 'small-alone', small, 9_300);
  await prisma.$executeRawUnsafe('ANALYZE');
  const [byItself] = await finish(prisma, [await start(prisma, alone)]);
  const bigRun = await start(prisma, big);
  await new Promise((r) => setTimeout(r, 3_000));
  const [bigDone, littleDone] = await finish(prisma, [bigRun, await start(prisma, little)]);
  await stopWorkers();

  log(`a model that takes ${modelMs} ms for each answer`);
  const slow: Array<{ workers: number; conversations: number; seconds: number; perSecond: number }> = [];
  for (const workers of [1, 2, 4]) {
    const org = await organization(prisma, `slow-${workers}`, 240, 9_400 + workers);
    startWorkers(workers, { BENCH_SLOW_MS: String(modelMs) });
    await new Promise((r) => setTimeout(r, 2_500));
    const [r] = await finish(prisma, [await start(prisma, org)]);
    slow.push({ workers, conversations: r!.conversations, seconds: r!.seconds, perSecond: Math.round((r!.conversations / r!.seconds) * 10) / 10 });
    await stopWorkers();
  }
  return {
    note: 'Synthetic data and the mock model on one machine. The delay of the model is simulated: no real model was called.',
    equalOrganizations: { runs: together, conversationsPerSecond: Math.round((together.reduce((n, r) => n + r.conversations, 0) / togetherSeconds) * 10) / 10, resultsInTheWrongOrganization: crossed!.n },
    smallAfterLarge: { smallAlone: byItself, large: bigDone, small: littleDone },
    simulatedModelDelay: { msPerCall: modelMs, tasksPerWorker: 4, conversationsAtOncePerTask: 4, runs: slow },
  };
}

const admin = createPrismaClient(adminUrl.toString());
await admin.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
const prisma = createPrismaClient(dbUrl.toString());
try {
  execFileSync(process.execPath, [`${root}packages/db/node_modules/prisma/build/index.js`, 'migrate', 'deploy'], { cwd: `${root}packages/db`, env: { ...process.env, DATABASE_URL: dbUrl.toString(), PRISMA_HIDE_UPDATE_MESSAGE: '1' }, stdio: 'pipe' });
  const text = `${JSON.stringify(await main(prisma), null, 2)}\n`;
  process.stdout.write(text);
  if (values.out) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, text);
  }
} finally {
  await stopWorkers();
  await prisma.$disconnect();
  // Only ever the database created above.
  if (/_test_bench_[0-9a-f]{8}$/.test(dbName)) await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.$disconnect();
  const { Redis } = await import('ioredis');
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6390');
  for await (const keys of redis.scanStream({ match: `${prefix}:*`, count: 500 }) as AsyncIterable<string[]>) if (keys.length) await redis.del(...keys);
  redis.disconnect();
}
process.exit(0);
