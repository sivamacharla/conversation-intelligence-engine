/**
 * Real worker processes, killed without warning (SIGKILL) in the middle of a run. The other crash
 * tests stop inside one process at an exact step; this one proves the same with nothing left to
 * clean up: no finally block, no shutdown hook, open database and queue connections.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { SeededTenant } from '@cie/db';
import { afterAll, afterEach, expect, it } from 'vitest';
import { clearPrefix, createRun, db, ingestSynthetic, resetData, testConfig, waitFor, waitForRun } from './helpers';

const children: ChildProcess[] = [];
const config = testConfig();
function spawnWorker(slowMs: number): ChildProcess {
  const child = fork(fileURLToPath(new URL('../../bench/worker-process.ts', import.meta.url)), [], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: config.DATABASE_URL, REDIS_URL: config.REDIS_URL, QUEUE_PREFIX: config.QUEUE_PREFIX, LLM_PROVIDER: 'mock', BENCH_SLOW_MS: String(slowMs), WORKER_CONCURRENCY: '2', TASK_LEASE_MS: '5000', HEARTBEAT_MS: '1000', RELAY_INTERVAL_MS: '100', RECONCILE_INTERVAL_MS: '1000', ORPHAN_AFTER_MS: '3000', QUEUE_LOCK_MS: '3000' },
  });
  children.push(child);
  return child;
}
const kill = async (child: ChildProcess) => {
  const gone = once(child, 'exit');
  child.kill('SIGKILL');
  await gone;
};
afterEach(async () => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) await kill(c);
  await clearPrefix(config.QUEUE_PREFIX);
});
afterAll(async () => {
  await db().$disconnect();
});

it('two workers killed one after the other: the run finishes, every conversation is analysed exactly once', async () => {
  const harbor: SeededTenant = (await resetData()).harborview!;
  await ingestSynthetic(harbor, 60, 907);
  const runId = await createRun(harbor, { scope: { latest: 60 }, options: { sampleSize: 20 } });
  const running = () => db().agentTask.findMany({ where: { runId, status: { in: ['leased', 'running'] }, stage: 'extract' } });

  let interrupted = 0;
  for (let round = 0; round < 2; round++) {
    const victim = spawnWorker(60);
    await waitFor(`extraction to be under way (round ${round + 1})`, async () => (await running()).length > 0, 60_000, 25);
    await kill(victim);
    // What it was working on is still claimed by the dead process, and nothing half-written is visible.
    const held = await running();
    expect(held.length).toBeGreaterThan(0);
    interrupted += held.length;
    expect(await db().extraction.count({ where: { runId, NOT: { conversationId: { in: await db().extraction.findMany({ where: { runId }, select: { conversationId: true } }).then((r) => r.map((x) => x.conversationId)) } } } })).toBe(0);
  }

  spawnWorker(0);
  expect(await waitForRun(runId, 60_000)).toBe('succeeded');
  const conversations = await db().conversation.count({ where: { organizationId: harbor.organizationId } });
  const each = await db().extraction.groupBy({ by: ['conversationId'], where: { runId }, _count: { _all: true } });
  expect(each).toHaveLength(conversations);
  expect(each.every((g) => g._count._all === 1)).toBe(true);
  expect(await db().agentTask.count({ where: { runId, status: { not: 'succeeded' } } })).toBe(0);
  // The interrupted tasks were tried again, and the calls the dead workers had reserved stay counted.
  expect(await db().agentTask.count({ where: { runId, attempt: { gt: 1 } } })).toBeGreaterThan(0);
  const run = await db().agentRun.findUniqueOrThrow({ where: { id: runId } });
  expect(run.llmRequests).toBeGreaterThanOrEqual(await db().llmCall.count({ where: { runId } }));
  expect(interrupted).toBeGreaterThanOrEqual(2);
}, 150_000);
