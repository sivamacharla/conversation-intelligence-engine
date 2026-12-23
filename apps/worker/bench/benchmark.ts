/**
 * Reproducible end-to-end benchmark on synthetic data with the mock provider:
 *   pnpm benchmark:mock --size 10000 [--analyse 2000] [--workers 2] [--concurrency 4] [--out file.json]
 * `--plans` adds execution plans; `--without-new-indexes` drops the search and analytics indexes
 * first, to measure what they cost and save.
 *
 * It creates its own database next to TEST_DATABASE_URL and drops only that one. Numbers describe
 * this machine, this data and a model that answers instantly; they are not customer traffic, and
 * with a real model its latency and rate limits would dominate.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, totalmem } from 'node:os';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createAnalysisRun, createChatToolBackend, createPrismaClient, intelligenceOverview, listConversations, queryLatest, readOnly, runIngestionBatch, seedDemoTenants, windowCellsSql, type PrismaClient } from '@cie/db';
import { CreateAnalysisRunBody, IntelligenceQuery } from '@cie/contracts';
import { generateDataset, toJsonl } from '@cie/evals';
import { DEFAULT_LIMITS } from '@cie/ingestion';
import { Prisma } from '@prisma/client';

const { values } = parseArgs({ options: { size: { type: 'string', default: '1000' }, analyse: { type: 'string' }, workers: { type: 'string', default: '2' }, concurrency: { type: 'string', default: '4' }, repeat: { type: 'string', default: '30' }, out: { type: 'string' }, plans: { type: 'boolean', default: false }, 'without-new-indexes': { type: 'boolean', default: false } } });
const int = (v: string, lo: number, hi: number) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`expected a whole number from ${lo} to ${hi}, got ${v}`);
  return n;
};
const size = int(values.size, 100, 1_000_000);
const analyse = Math.min(size, int(values.analyse ?? String(Math.min(size, 5_000)), 1, 1_000_000));
const workers = int(values.workers, 1, 8);
const concurrency = int(values.concurrency, 1, 16);
const repeat = int(values.repeat, 5, 1_000);
const log = (m: string) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${m}\n`);

const root = fileURLToPath(new URL('../../../', import.meta.url));
const adminUrl = new URL(process.env.TEST_DATABASE_URL ?? '');
const adminName = adminUrl.pathname.slice(1);
if (!adminName.endsWith('_test')) throw new Error('TEST_DATABASE_URL must name a database ending in _test.');
const dbName = `${adminName}_bench_${randomBytes(4).toString('hex')}`;
const dbUrl = new URL(adminUrl);
dbUrl.pathname = `/${dbName}`;
const prefix = `cie-bench-${randomBytes(4).toString('hex')}`;

const q = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? 0;
const summary = (ms: number[]) => {
  const s = [...ms].sort((a, b) => a - b);
  const r = (x: number) => Math.round(x * 10) / 10;
  return { n: s.length, p50: r(q(s, 0.5)), p95: r(q(s, 0.95)), p99: r(q(s, 0.99)), max: r(s.at(-1) ?? 0) };
};
/** Wall time, this process's CPU time and its peak memory while `fn` runs. */
async function measured<T>(fn: () => Promise<T>) {
  const cpu = process.cpuUsage();
  const t = performance.now();
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);
  try {
    const value = await fn();
    const used = process.cpuUsage(cpu);
    const ms = performance.now() - t;
    return { value, ms: Math.round(ms), cpuPercentOfOneCore: Math.round(((used.user + used.system) / 1_000 / ms) * 100), peakRssMb: Math.round(peak / 1_048_576) };
  } finally {
    clearInterval(timer);
  }
}

interface WorkerStats { cpuMs: number; rssMb: number }
function startWorkerProcess(env: Record<string, string>): { child: ChildProcess; stats: () => WorkerStats } {
  let latest: WorkerStats = { cpuMs: 0, rssMb: 0 };
  const child = fork(fileURLToPath(new URL('./worker-process.ts', import.meta.url)), [], { execArgv: process.execArgv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, ...env } });
  child.on('message', (m: WorkerStats) => (latest = { cpuMs: m.cpuMs, rssMb: Math.max(latest.rssMb, m.rssMb) }));
  return { child, stats: () => latest };
}
const workerEnv = (extra: Record<string, string> = {}) => ({ NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: dbUrl.toString(), QUEUE_PREFIX: prefix, WORKER_CONCURRENCY: String(concurrency), RELAY_INTERVAL_MS: '100', LLM_PROVIDER: 'mock', ...extra });
const until = async (what: string, fn: () => Promise<boolean>, timeoutMs: number, everyMs = 250) => {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, everyMs))) if (await fn()) return;
  throw new Error(`timed out: ${what}`);
};

async function main(prisma: PrismaClient) {
  const organizationId = (await seedDemoTenants(prisma)).harborview!.organizationId;
  const userId = (await prisma.membership.findFirstOrThrow({ where: { organizationId, role: 'analyst' } })).userId;

  if (values['without-new-indexes']) for (const i of ['transcript_segments_text_trgm_idx', 'conversations_transcript_text_trgm_idx', 'extractions_latest_idx']) await prisma.$executeRawUnsafe(`DROP INDEX "${i}"`);
  /** Committed transactions in this database so far. PostgreSQL publishes them with up to a second's delay. */
  const commits = async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    return (await prisma.$queryRaw<Array<{ n: number }>>`SELECT xact_commit::float8 AS n FROM pg_stat_database WHERE datname = current_database()`)[0]!.n;
  };
  const atStart = await commits();
  log(`ingesting ${size} synthetic conversations`);
  let bytes = 0;
  const batchMs: number[] = [];
  const ingest = await measured(async () => {
    for (let done = 0, seed = 1; done < size; seed++) {
      const n = Math.min(5_000, size - done);
      const file = Buffer.from(toJsonl(generateDataset({ size: n, seed: 1_000 + seed })));
      bytes += file.length;
      const t = performance.now();
      await runIngestionBatch(prisma, { organizationId, userId, fileName: `bench-${seed}.jsonl`, source: Readable.from([file]), limits: DEFAULT_LIMITS });
      batchMs.push(performance.now() - t);
      done += n;
    }
  });
  const [stored] = await prisma.$queryRaw<Array<{ conversations: number; segments: number; mb: number }>>`SELECT (SELECT count(*) FROM conversations)::int AS conversations, (SELECT count(*) FROM transcript_segments)::int AS segments, (pg_database_size(current_database()) / 1048576)::int AS mb`;
  await prisma.$executeRawUnsafe('ANALYZE');
  const afterIngest = await commits();

  log(`analysing ${analyse} with ${workers} workers x ${concurrency}`);
  const ids = (await prisma.conversation.findMany({ where: { organizationId }, orderBy: { startedAt: 'desc' }, take: analyse, select: { id: true } })).map((c) => c.id);
  const run = async (conversationIds: string[], taxonomyVersionId?: string) =>
    (await createAnalysisRun(prisma, { organizationId, userId, idempotencyKey: randomBytes(8).toString('hex'), body: CreateAnalysisRunBody.parse({ scope: { conversationIds }, ...(taxonomyVersionId ? { taxonomyVersionId } : {}), budget: { maxRequests: 5_000, maxTokens: 5_000_000 } }), provider: 'mock', model: 'mock-rules-v1' })).runId;
  const finished = async () => (await prisma.agentRun.count({ where: { status: { in: ['queued', 'running'] } } })) === 0;
  const procs = Array.from({ length: workers }, () => startWorkerProcess(workerEnv()));
  const analysis = await measured(async () => {
    // One taxonomy for all: the first run discovers it, the others reuse it.
    await run(ids.slice(0, 500));
    await until('first run', finished, 600_000);
    const taxonomy = (await prisma.taxonomyVersion.findFirstOrThrow({ where: { organizationId } })).id;
    for (let i = 500; i < ids.length; i += 500) await run(ids.slice(i, i + 500), taxonomy);
    await until('analysis', finished, 3_600_000);
  });
  await new Promise((r) => setTimeout(r, 600));
  const workerStats = procs.map((p) => p.stats());
  const afterAnalysis = await commits();
  const [tasks] = await prisma.$queryRaw<Array<{ wait50: number; wait95: number; wait99: number; run50: number; run95: number; run99: number; failed: number }>>`
    SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY w) AS wait50, percentile_cont(0.95) WITHIN GROUP (ORDER BY w) AS wait95, percentile_cont(0.99) WITHIN GROUP (ORDER BY w) AS wait99,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY r) AS run50, percentile_cont(0.95) WITHIN GROUP (ORDER BY r) AS run95, percentile_cont(0.99) WITHIN GROUP (ORDER BY r) AS run99, (count(*) FILTER (WHERE status <> 'succeeded'))::int AS failed
    FROM (SELECT status, extract(epoch FROM started_at - created_at) * 1000 AS w, extract(epoch FROM finished_at - started_at) * 1000 AS r FROM agent_tasks WHERE finished_at IS NOT NULL) t`;
  const [tokens] = await prisma.$queryRaw<Array<{ input: number; output: number; calls: number }>>`SELECT sum(input_tokens)::float8 AS input, sum(output_tokens)::float8 AS output, count(*)::int AS calls FROM llm_calls`;
  const extracted = await prisma.extraction.count();

  log('recovery: killing a worker in the middle of a run');
  for (const p of procs) p.child.kill();
  const lease = { TASK_LEASE_MS: '5000', HEARTBEAT_MS: '1000', RECONCILE_INTERVAL_MS: '1000' };
  const victim = startWorkerProcess(workerEnv({ ...lease, BENCH_SLOW_MS: '40' }));
  const target = await run(ids.slice(0, Math.min(200, ids.length)), (await prisma.taxonomyVersion.findFirstOrThrow({ where: { organizationId } })).id);
  await until('a running task', async () => (await prisma.agentTask.count({ where: { runId: target, status: 'running' } })) > 0, 60_000, 20);
  victim.child.kill('SIGKILL');
  const killed = performance.now();
  const interrupted = await prisma.agentTask.findMany({ where: { runId: target, status: { in: ['leased', 'running'] } }, select: { id: true } });
  const rescuer = startWorkerProcess(workerEnv(lease));
  await until('recovery', async () => (await prisma.agentTask.count({ where: { id: { in: interrupted.map((t) => t.id) }, status: 'succeeded' } })) === interrupted.length, 120_000, 50);
  const recoveryMs = Math.round(performance.now() - killed);
  await until('the rest', finished, 120_000, 50);
  const runFinishedMs = Math.round(performance.now() - killed);
  const duplicates = (await prisma.extraction.count({ where: { runId: target } })) !== Math.min(200, ids.length);
  rescuer.child.kill();

  log('queries');
  await prisma.$executeRawUnsafe('ANALYZE');
  const span = await prisma.conversation.aggregate({ _min: { startedAt: true }, _max: { startedAt: true } });
  const to = new Date(span._max.startedAt!.getTime() + 1);
  const from = new Date(Math.max(span._min.startedAt!.getTime(), to.getTime() - 90 * 86_400_000));
  const window = IntelligenceQuery.parse({ from: from.toISOString(), to: to.toISOString() });
  const chat = createChatToolBackend(prisma, organizationId, { timeoutMs: 60_000 });
  const one = (await prisma.conversation.findFirstOrThrow({ where: { organizationId }, select: { id: true } })).id;
  const queries: Record<string, () => Promise<unknown>> = {
    'dashboard overview (90 days)': () => intelligenceOverview(prisma, organizationId, window, 60_000),
    'chat: rates by product': () => chat.run('rate_by_group', { metric: 'unresolved_rate', dimension: 'product' }),
    'chat: evidence for a topic': () => chat.run('find_evidence', { topic: 'billing_dispute' }),
    'transcript search, common word': () => chat.run('search_transcripts', { text: 'router' }),
    'transcript search, no match': () => chat.run('search_transcripts', { text: 'zzqqxx' }),
    'conversation list, first page': () => listConversations(prisma, organizationId, { limit: 25 }),
    'conversation list with text filter': () => listConversations(prisma, organizationId, { limit: 25, q: 'duplicate charge' }),
    'conversation list, text without a match': () => listConversations(prisma, organizationId, { limit: 25, q: 'zzqqxx' }),
    'one conversation': () => prisma.conversation.findUnique({ where: { id: one }, include: { segments: true } }),
  };
  const latency: Record<string, ReturnType<typeof summary>> = {};
  for (const [name, fn] of Object.entries(queries)) {
    await fn();
    const ms: number[] = [];
    const stopAt = performance.now() + 20_000;
    for (let i = 0; i < repeat && (i < 5 || performance.now() < stopAt); i++) {
      const t = performance.now();
      await fn();
      ms.push(performance.now() - t);
    }
    latency[name] = summary(ms);
  }
  const plans: Record<string, string[]> = {};
  if (values.plans) {
    const taxonomyVersionId = (await prisma.taxonomyVersion.findFirstOrThrow({ where: { organizationId } })).id;
    const explain = (name: string, sql: Prisma.Sql, run: typeof queryLatest = (tx, q) => tx.$queryRaw(q)) =>
      readOnly(prisma, 60_000, async (tx) => (plans[name] = (await run<{ 'QUERY PLAN': string }>(tx, Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${sql}`)).map((r) => r['QUERY PLAN'])));
    await explain('dashboard cells', windowCellsSql({ organizationId, taxonomyVersionId, from, to }), queryLatest);
    await explain('transcript search', Prisma.sql`SELECT DISTINCT ON (ts.conversation_id) ts.conversation_id, ts.id FROM transcript_segments ts JOIN conversations c ON c.id = ts.conversation_id AND c.organization_id = ${organizationId}::uuid WHERE ts.organization_id = ${organizationId}::uuid AND ts.text ILIKE ${'%zzqqxx%'} ORDER BY ts.conversation_id, ts.segment_index LIMIT 5`);
  }

  const perConversation = { inputTokens: Math.round((tokens?.input ?? 0) / extracted), outputTokens: Math.round((tokens?.output ?? 0) / extracted), modelCalls: Math.round(((tokens?.calls ?? 0) / extracted) * 100) / 100 };
  const { value: _i, ...ingestM } = ingest;
  const { value: _a, ...analysisM } = analysis;
  return {
    note: 'Synthetic data, mock model that answers instantly, one machine. Not customer traffic and not real-model throughput.',
    machine: { cpu: cpus()[0]?.model.trim(), logicalCpus: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30), os: `${platform()} ${release()}`, node: process.version, database: 'PostgreSQL 17 in Docker on the same machine' },
    parameters: { size, analyse, workers, concurrency, repeat, newIndexes: !values['without-new-indexes'] },
    ingestion: { ...ingestM, megabytes: Math.round(bytes / 1_048_576), conversationsPerSecond: Math.round(size / (ingest.ms / 1_000)), transactionsPerConversation: Math.round(((afterIngest - atStart) / size) * 100) / 100, batchesOf5000: summary(batchMs), stored },
    // How many were really analysed. Without --analyse that is at most 5,000, however many are stored, and a report must say so.
    analysis: { ...analysisM, conversationsAnalysed: ids.length, conversationsStored: stored!.conversations, conversationsPerSecond: Math.round((ids.length / (analysis.ms / 1_000)) * 10) / 10, transactionsPerConversation: Math.round(((afterAnalysis - afterIngest) / ids.length) * 10) / 10, workerCpuPercentOfOneCore: workerStats.map((w) => Math.round((w.cpuMs / analysis.ms) * 100)), workerPeakRssMb: workerStats.map((w) => w.rssMb), queueWaitMs: { p50: Math.round(tasks!.wait50), p95: Math.round(tasks!.wait95), p99: Math.round(tasks!.wait99) }, taskMs: { p50: Math.round(tasks!.run50), p95: Math.round(tasks!.run95), p99: Math.round(tasks!.run99) }, failedTasks: tasks!.failed },
    recovery: { leaseMs: 5_000, interruptedTasks: interrupted.length, msFromKillToInterruptedTasksRedone: recoveryMs, msFromKillToRunFinished: runFinishedMs, duplicateOrMissingExtractions: duplicates },
    queryLatencyMs: latency,
    costPerConversation: { ...perConversation, formula: 'inputTokens x input price + outputTokens x output price; tokens are estimated, not reported by a provider', exampleUsdAt1And4PerMTok: Math.round((perConversation.inputTokens * 1 + perConversation.outputTokens * 4)) / 1e6 },
    ...(values.plans ? { plans } : {}),
  };
}

const admin = createPrismaClient(adminUrl.toString());
await admin.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
const prisma = createPrismaClient(dbUrl.toString());
try {
  execFileSync(process.execPath, [`${root}packages/db/node_modules/prisma/build/index.js`, 'migrate', 'deploy'], { cwd: `${root}packages/db`, env: { ...process.env, DATABASE_URL: dbUrl.toString(), PRISMA_HIDE_UPDATE_MESSAGE: '1' }, stdio: 'pipe' });
  const report = await main(prisma);
  const text = `${JSON.stringify(report, null, 2)}\n`;
  process.stdout.write(text);
  if (values.out) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, text);
  }
} finally {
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
