/**
 * Restarts the Redis container while a run is in progress. Opt-in, because it interrupts every
 * client of that Redis: CIE_REDIS_RESTART_TEST=1 (container name from CIE_REDIS_CONTAINER, default
 * cie-redis-1). Runs in the separate resilience workflow, not in the default CI job.
 */
import { spawnSync } from 'node:child_process';
import type { SeededTenant } from '@cie/db';
import { afterAll, describe, expect, it } from 'vitest';
import { clearPrefix, createRun, db, ingestSynthetic, resetData, startTestWorker, testConfig, waitFor, waitForRun } from './helpers';

const enabled = process.env.CIE_REDIS_RESTART_TEST === '1';
const CONTAINER = process.env.CIE_REDIS_CONTAINER ?? 'cie-redis-1';

afterAll(async () => {
  await db().$disconnect();
});

describe.skipIf(!enabled)('Redis restart during a run (opt-in: CIE_REDIS_RESTART_TEST=1)', () => {
  it('the worker reconnects and the run still finishes, each conversation extracted once', async () => {
    const tenants: Record<string, SeededTenant> = await resetData();
    const harbor = tenants.harborview!;
    await ingestSynthetic(harbor, 60, 301);
    const runId = await createRun(harbor, { scope: { latest: 60 }, options: { sampleSize: 20 } });
    const config = testConfig({ RECONCILE_INTERVAL_MS: '2000', ORPHAN_AFTER_MS: '3000', WORKER_CONCURRENCY: '1', EXTRACTION_CONCURRENCY: '1' });
    const worker = await startTestWorker(config);
    try {
      await waitFor('discovery to finish', async () => (await db().agentTask.count({ where: { runId, stage: 'extract' } })) > 0);
      const restarted = spawnSync('docker', ['restart', '--time', '1', CONTAINER], { encoding: 'utf8' });
      expect(restarted.status, restarted.stderr).toBe(0);
      expect(await waitForRun(runId, 120_000)).toBe('succeeded');
      const conversations = await db().conversation.count({ where: { organizationId: harbor.organizationId } });
      expect(await db().extraction.count({ where: { runId } })).toBe(conversations);
      const perConversation = await db().extraction.groupBy({ by: ['conversationId'], where: { runId }, _count: { _all: true } });
      expect(perConversation.every((g) => g._count._all === 1)).toBe(true);
    } finally {
      await worker.stop();
      await clearPrefix(config.QUEUE_PREFIX);
    }
  });
});
