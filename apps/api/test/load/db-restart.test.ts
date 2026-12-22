/**
 * Database restart during ingestion. Restarts the local Docker PostgreSQL container mid-upload, so
 * it only runs when CIE_DB_RESTART_TEST=1 (it interrupts every database in that container).
 *   CIE_DB_RESTART_TEST=1 pnpm --filter @cie/api test:load -- db-restart
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createTestApp, db, HARBOR, jsonl, login, resetData, row, upload, type BatchJson } from '../integration/helpers';

const CONTAINER = process.env.CIE_DB_CONTAINER ?? 'cie-postgres-1';
const enabled = process.env.CIE_DB_RESTART_TEST === '1';

/** Polls `probe`; while the database is restarting a probe may throw, which counts as "not yet". */
async function until<T>(probe: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  const attempt = () => probe().catch(() => undefined);
  let value = await attempt();
  while ((value === undefined || !ok(value)) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    value = await attempt();
  }
  return value;
}

describe.runIf(enabled)('database restart during ingestion', () => {
  it('fails the interrupted batch, reports readiness honestly, then recovers the same upload exactly once', async () => {
    await resetData();
    const t = await createTestApp({ INGEST_LEASE_SECONDS: '3' });
    try {
      const token = await login(t.app, HARBOR.analyst);
      await t.app.listen({ host: '127.0.0.1', port: 0 });
      const port = (t.app.server.address() as AddressInfo).port;
      const rows = Array.from({ length: 600 }, (_, i) => row(`dbr-${i}`, `Agent: hello ${i}\nCustomer: question ${i}`));
      const content = jsonl(rows);
      const key = `db-restart-${randomUUID()}`;

      const boundary = `----cie-dbr-${randomUUID()}`;
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/ingestion/batches',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${token}`, 'idempotency-key': key },
      });
      const response = new Promise<number>((resolve) => {
        req.on('response', (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', () => resolve(0));
      });
      req.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="dbr.jsonl"\r\nContent-Type: application/octet-stream\r\n\r\n`);
      req.write(content.slice(0, Math.floor(content.length / 2)));
      const batch = await until(() => db().ingestionBatch.findFirst({ where: { idempotencyKey: key } }), (b) => (b?.acceptedCount ?? 0) >= 250, 15_000);
      expect(batch?.acceptedCount).toBe(250);

      const restarted = spawnSync('docker', ['restart', '--time', '1', CONTAINER], { encoding: 'utf8' });
      expect(restarted.status, restarted.stderr).toBe(0);
      const duringOutage = await t.app.inject({ method: 'GET', url: '/health/ready' });

      req.end(`${content.slice(Math.floor(content.length / 2))}\r\n--${boundary}--\r\n`);
      const firstStatus = await response;

      const ready = await until(async () => (await t.app.inject({ method: 'GET', url: '/health/ready' })).statusCode, (s) => s === 200, 60_000);
      expect(ready).toBe(200);
      const settled = await until(() => db().ingestionBatch.findUnique({ where: { id: batch!.id } }), (b) => b?.status === 'failed', 30_000);
      const committedBefore = await db().conversation.count({ where: { batchId: batch!.id } });

      const retry = await upload(t.app, { token, fileName: 'dbr.jsonl', content, idempotencyKey: key });
      const retried = retry.json<{ batch: BatchJson & { retryOf: string | null } }>().batch;
      console.warn(
        `LOAD_METRICS ${JSON.stringify({
          scenario: 'db-restart',
          firstResponseStatus: firstStatus,
          readyDuringOutage: duringOutage.statusCode,
          failedBatch: { status: settled?.status, errorCode: settled?.errorCode, accepted: settled?.acceptedCount, committed: committedBefore },
          retry: { status: retry.statusCode, retryOf: retried.retryOf, counts: retried.counts },
        })}`,
      );
      expect(duringOutage.statusCode).toBe(503);
      expect(settled?.status).toBe('failed');
      expect(settled?.acceptedCount).toBe(committedBefore);
      expect(retry.statusCode).toBe(201);
      expect(retried.retryOf).toBe(batch!.id);
      expect(retried.counts.accepted + committedBefore).toBe(600);
      expect(await db().conversation.count({ where: { externalId: { startsWith: 'dbr-' } } })).toBe(600);
    } finally {
      await t.app.close();
    }
  }, 180_000);
});
