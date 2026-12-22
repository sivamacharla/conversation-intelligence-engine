/**
 * Phase B: database, idempotency, recovery and migration edge cases against real PostgreSQL.
 * "defect" marks a case that failed before its fix; "policy" pins a documented choice.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrismaClient, reconcileStaleBatches, reredactConversations, startReconciler } from '@cie/db';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { createTestApp, db, HARBOR, jsonl, login, resetData, row, upload, type BatchJson, type TestApp } from './helpers';

let t: TestApp;
let token: string;
let orgId: string;

beforeEach(async () => {
  await resetData();
  t = await createTestApp();
  token = await login(t.app, HARBOR.analyst);
  orgId = (await t.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } })).json<{ organization: { id: string } }>().organization.id;
});
afterEach(async () => {
  await t.app.close();
});

type UploadBody = { batch: BatchJson & { retryOf: string | null }; replayed: boolean };
type ErrorBody = { error: { code: string; details?: Record<string, unknown> } };
const rows = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => row(`${prefix}-${i}`, `Agent: Hello caller ${i}, how can I help today?\nCustomer: I have a question about bill ${i}.`));
const committed = (batchId: string) => db().conversation.count({ where: { batchId } });
const batchByKey = (key: string) =>
  db().ingestionBatch.findUnique({ where: { organizationId_idempotencyKey: { organizationId: orgId, idempotencyKey: key } } });

async function waitFor<T>(probe: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await probe();
  while (!ok(value) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    value = await probe();
  }
  return value;
}

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ host: '127.0.0.1', port: 0 });
  return (app.server.address() as AddressInfo).port;
}

function openUpload(port: number, bearer: string, idempotencyKey: string, fileName = 'slow.jsonl') {
  const boundary = `----cie-b-${randomUUID()}`;
  const req = httpRequest({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/v1/ingestion/batches',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${bearer}`, 'idempotency-key': idempotencyKey },
  });
  const response = new Promise<{ status: number; body: string } | { error: string }>((resolve) => {
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (error) => resolve({ error: error.message }));
  });
  req.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  return {
    write: (text: string) => new Promise<void>((resolve) => req.write(text, () => resolve())),
    finish: () => new Promise<void>((resolve) => req.end(`\r\n--${boundary}--\r\n`, () => resolve())),
    abort: () => req.destroy(),
    response,
  };
}

async function withTrigger<T>(name: string, body: string, fn: () => Promise<T>): Promise<T> {
  await db().$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger AS $$ BEGIN ${body}; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await db().$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON conversations FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try {
    return await fn();
  } finally {
    await db().$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON conversations`);
    await db().$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`);
  }
}

describe('B-idem: identity is never claimed from a prefix', () => {
  it('two different oversized files that share the first 64 KiB: the second gets its own 413 with identity "unknown", not a replay', async () => {
    await t.app.close();
    t = await createTestApp({ INGEST_MAX_UPLOAD_BYTES: '100000' });
    // Over the 100 KB limit but under the Content-Length precheck (limit + 64 KB), so the pipeline
    // itself sees the files; the shared prefix is longer than 64 KiB.
    const shared = jsonl(rows('big', 350));
    const a = shared + jsonl(rows('tail-a', 200));
    const b = shared + jsonl(rows('tail-b', 200));
    expect(Buffer.byteLength(shared)).toBeGreaterThan(64 * 1024);
    expect(Buffer.byteLength(shared)).toBeLessThan(100_000);
    expect(Buffer.byteLength(a)).toBeGreaterThan(100_000);
    expect(Buffer.byteLength(a)).toBeLessThan(100_000 + 64 * 1024);
    const first = await upload(t.app, { token, fileName: 'big.jsonl', content: a, idempotencyKey: 'big-key-0001' });
    expect(first.statusCode).toBe(413);
    const second = await upload(t.app, { token, fileName: 'big.jsonl', content: b, idempotencyKey: 'big-key-0001' });
    expect(second.statusCode).toBe(413);
    expect(second.json<ErrorBody>().error.details).toMatchObject({ replayed: false, identity: 'unknown' });
    const small = await upload(t.app, { token, fileName: 'big.jsonl', content: shared, idempotencyKey: 'big-key-0001' });
    expect(small.statusCode).toBe(409);
  });

  it('policy: a byte-identical failed file is a replay only with the full hash, and the extension is part of the request', async () => {
    const binary = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x00, 0x00, 0x10, 0x20]);
    expect((await upload(t.app, { token, fileName: 'x.jsonl', content: binary, idempotencyKey: 'ext-key-0001' })).statusCode).toBe(415);
    const again = await upload(t.app, { token, fileName: 'x.jsonl', content: binary, idempotencyKey: 'ext-key-0001' });
    expect(again.json<ErrorBody>().error.details).toMatchObject({ replayed: true, identity: 'full_hash' });

    const text = jsonl(rows('ext', 2));
    expect((await upload(t.app, { token, fileName: 'notes.txt', content: text, idempotencyKey: 'ext-key-0002' })).statusCode).toBe(415);
    const renamed = await upload(t.app, { token, fileName: 'notes.jsonl', content: text, idempotencyKey: 'ext-key-0002' });
    expect(renamed.statusCode).toBe(409);
  });

  it('policy: identical bytes of a completed upload replay under another accepted extension (the format is read from the content)', async () => {
    const text = jsonl(rows('ext2', 2));
    expect((await upload(t.app, { token, fileName: 'a.jsonl', content: text, idempotencyKey: 'ext-key-0003' })).statusCode).toBe(201);
    const asCsv = await upload(t.app, { token, fileName: 'a.csv', content: text, idempotencyKey: 'ext-key-0003' });
    expect(asCsv.statusCode).toBe(200);
    expect(asCsv.json<UploadBody>().replayed).toBe(true);
  });
});

describe('B-idem: crashes and lost responses', () => {
  it('a response lost after the client sent everything: the same-key retry gets a truthful answer and no row is stored twice', async () => {
    const port = await listen(t.app);
    const content = jsonl(rows('lost', 600));
    const up = openUpload(port, token, 'lost-key-0001');
    await up.write(content);
    await up.finish();
    up.abort(); // the client goes away before reading the response
    await up.response;
    const settled = (b: Awaited<ReturnType<typeof batchByKey>>) => b !== null && b.status !== 'processing' && b.status !== 'received';
    // Three truthful outcomes, depending on how far the server got before it saw the disconnect.
    const batch = await waitFor(() => batchByKey('lost-key-0001'), settled, 10_000);
    const retry = await upload(t.app, { token, fileName: 'slow.jsonl', content, idempotencyKey: 'lost-key-0001' });
    if (batch === null) {
      // It saw the disconnect before creating a batch: nothing was stored, and the retry starts fresh.
      expect(retry.statusCode).toBe(201);
      expect(retry.json<UploadBody>()).toMatchObject({ replayed: false, batch: { retryOf: null } });
    } else if (batch.status === 'completed') {
      expect(retry.statusCode).toBe(200);
      expect(retry.json<UploadBody>().replayed).toBe(true);
    } else {
      expect(settled(batch), `batch still ${batch.status} after 10 s`).toBe(true);
      expect(batch.errorCode).toBe('ingestion_interrupted');
      expect(retry.statusCode).toBe(201);
      expect(retry.json<UploadBody>().batch.retryOf).toBe(batch.id);
    }
    expect(await db().conversation.count({ where: { organizationId: orgId } })).toBe(600);
  });

  it('a crash before any fingerprint was recorded: the stale batch is failed on the next same-key request, which then recovers', async () => {
    const dead = await db().ingestionBatch.create({
      data: { organizationId: orgId, status: 'processing', idempotencyKey: 'dead-key-0001', schemaVersion: 'cie.v1', parserVersion: 'parse-v1', redactionVersion: 'redact-v2' },
    });
    await db().$executeRaw`UPDATE ingestion_batches SET heartbeat_at = now() - interval '10 minutes' WHERE id = ${dead.id}::uuid`;
    const res = await upload(t.app, { token, fileName: 'a.jsonl', content: jsonl(rows('dead', 3)), idempotencyKey: 'dead-key-0001' });
    expect(res.statusCode).toBe(201);
    expect(res.json<UploadBody>().batch.retryOf).toBe(dead.id);
    expect(await db().ingestionBatch.findUniqueOrThrow({ where: { id: dead.id } })).toMatchObject({ status: 'failed', errorCode: 'ingestion_interrupted' });
  });
});

describe('B-lease: slow transactions, slow clients, reconciler failures', () => {
  it('a slow chunk transaction does not lose its lease while the heartbeat runs (lease 2 s, transaction 4 s)', async () => {
    await t.app.close();
    t = await createTestApp({ INGEST_LEASE_SECONDS: '2' });
    token = await login(t.app, HARBOR.analyst);
    const res = await withTrigger('phase_b_slow', "IF NEW.external_id = 'slowtx-0' THEN PERFORM pg_sleep(4); END IF", () =>
      upload(t.app, { token, fileName: 'a.jsonl', content: jsonl(rows('slowtx', 20)) }),
    );
    expect(res.statusCode).toBe(201);
    expect(res.json<UploadBody>().batch.counts.accepted).toBe(20);
  });

  it('if the lease is taken away during a transaction, that transaction is fenced and rolls back', async () => {
    const port = await listen(t.app);
    const up = openUpload(port, token, 'fence-tx-0001');
    const result = await withTrigger('phase_b_slow2', "IF NEW.external_id = 'fencetx-0' THEN PERFORM pg_sleep(3); END IF", async () => {
      await up.write(jsonl(rows('fencetx', 10)));
      await up.finish();
      const batch = await waitFor(() => batchByKey('fence-tx-0001'), (b) => b?.status === 'processing');
      await new Promise((r) => setTimeout(r, 1_000)); // the chunk transaction is now sleeping
      await db().$executeRaw`UPDATE ingestion_batches SET heartbeat_at = now() - interval '10 minutes' WHERE id = ${batch!.id}::uuid`;
      expect(await reconcileStaleBatches(db(), { leaseMs: 1_000, only: { id: batch!.id, organizationId: orgId } })).toEqual([batch!.id]);
      return { batch: batch!, res: await up.response };
    });
    expect('status' in result.res && result.res.status).toBe(503);
    expect(await committed(result.batch.id)).toBe(0);
    expect(await db().ingestionBatch.findUniqueOrThrow({ where: { id: result.batch.id } })).toMatchObject({ status: 'failed', acceptedCount: 0 });
  });

  it('an extremely slow client (pauses longer than the lease) keeps its batch alive and completes', async () => {
    await t.app.close();
    t = await createTestApp({ INGEST_LEASE_SECONDS: '2' });
    token = await login(t.app, HARBOR.analyst);
    const port = await listen(t.app);
    const up = openUpload(port, token, 'slow-client-0001');
    for (let i = 0; i < 4; i++) {
      await up.write(jsonl(rows(`slowc${i}`, 10)));
      await new Promise((r) => setTimeout(r, 1_500));
    }
    await up.finish();
    const res = await up.response;
    expect('status' in res && res.status).toBe(201);
    expect('status' in res && (JSON.parse(res.body) as UploadBody).batch.counts.accepted).toBe(40);
  }, 30_000);

  it('a database failure inside the reconciler is reported and retried, never thrown', async () => {
    const broken = createPrismaClient('postgresql://cie:wrong@127.0.0.1:1/none?connect_timeout=1');
    const errors: unknown[] = [];
    const reconciler = startReconciler(broken, { leaseMs: 1_000, intervalMs: 200, onError: (e) => errors.push(e) });
    await waitFor(async () => errors.length, (n) => n >= 2, 10_000);
    await reconciler.stop();
    // The client never connected; closing it can report that again, which is not what is tested.
    await broken.$disconnect().catch(() => undefined);
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });
});

describe('B-auth: session expiry during an upload', () => {
  it('policy: a session that expires (is not revoked) mid-upload does not stop it', async () => {
    const port = await listen(t.app);
    const up = openUpload(port, token, 'expire-key-0001');
    await up.write(jsonl(rows('exp-a', 260)));
    await waitFor(() => batchByKey('expire-key-0001'), (b) => (b?.acceptedCount ?? 0) >= 250);
    await db().session.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    await up.write(jsonl(rows('exp-b', 10)));
    await up.finish();
    const res = await up.response;
    expect('status' in res && res.status).toBe(201);
    expect((await batchByKey('expire-key-0001'))?.acceptedCount).toBe(270);
  });
});

describe('B-list: pagination while new rows arrive', () => {
  it('keyset pages never repeat or skip rows that existed when paging started', async () => {
    const at = (d: number) => new Date(Date.UTC(2026, 9, 10, 10, 0, 0) + d * 60_000).toISOString();
    const base = Array.from({ length: 12 }, (_, i) => row(`pg-${i}`, 'Agent: hi', { started_at: at(i) }));
    await upload(t.app, { token, fileName: 'a.jsonl', content: jsonl(base) });
    const get = (url: string) => t.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
    const seen: string[] = [];
    let page = (await get('/v1/conversations?limit=5')).json<{ items: Array<{ externalId: string }>; nextCursor: string | null }>();
    seen.push(...page.items.map((c) => c.externalId));
    const newer = Array.from({ length: 3 }, (_, i) => row(`pg-new-${i}`, 'Agent: hi', { started_at: at(100 + i) }));
    const older = Array.from({ length: 3 }, (_, i) => row(`pg-old-${i}`, 'Agent: hi', { started_at: at(-100 - i) }));
    await upload(t.app, { token, fileName: 'b.jsonl', content: jsonl([...newer, ...older]) });
    while (page.nextCursor) {
      page = (await get(`/v1/conversations?limit=5&cursor=${encodeURIComponent(page.nextCursor)}`)).json();
      seen.push(...page.items.map((c) => c.externalId));
    }
    expect(new Set(seen).size).toBe(seen.length);
    for (const r of base) expect(seen).toContain(r.external_id);
    for (const r of newer) expect(seen).not.toContain(r.external_id); // newer than the cursor: on page 1 next time
    for (const r of older) expect(seen).toContain(r.external_id);
  });
});

describe('B-migrate: re-redaction and an upgrade over populated data', () => {
  it('re-redaction masks what an older redactor missed, records spans, keeps offsets exact and is idempotent', async () => {
    const batch = await db().ingestionBatch.create({
      data: { organizationId: orgId, status: 'completed', schemaVersion: 'cie.v1', parserVersion: 'parse-v1', redactionVersion: 'redact-v1' },
    });
    const segments = [
      { speaker: 'customer' as const, text: 'my number is 415\u2011555\u20110134 and card [CARD]' },
      { speaker: 'customer' as const, text: 'the card is 4111 1111' },
      { speaker: 'agent' as const, text: 'go on' },
      { speaker: 'customer' as const, text: '1111 1111' },
    ];
    let cursor = 0;
    const withOffsets = segments.map((s, i) => {
      if (i) cursor += 1;
      const out = { ...s, charStart: cursor, charEnd: cursor + s.text.length };
      cursor += s.text.length;
      return out;
    });
    const transcriptText = segments.map((s) => s.text).join('\n');
    const conversation = await db().conversation.create({
      data: {
        organizationId: orgId,
        batchId: batch.id,
        externalId: 'legacy-1',
        startedAt: new Date('2026-09-01T10:00:00Z'),
        sourceTimezone: 'UTC',
        transcriptText,
        preview: transcriptText.slice(0, 200),
        segmentCount: 4,
        charCount: transcriptText.length,
        contentHash: 'a'.repeat(64),
        redactionCounts: { CARD: 1 },
        redactionVersion: 'redact-v1',
        schemaVersion: 'cie.v1',
      },
    });
    await db().transcriptSegment.createMany({
      data: withOffsets.map((s, i) => ({ organizationId: orgId, conversationId: conversation.id, segmentIndex: i, speaker: s.speaker, text: s.text, charStart: s.charStart, charEnd: s.charEnd })),
    });
    const first = await reredactConversations(db(), { organizationId: orgId });
    expect(first).toMatchObject({ scanned: 1, changed: 1, added: { PHONE: 1, CARD: 2 } });
    const after = await db().conversation.findUniqueOrThrow({ where: { id: conversation.id }, include: { segments: { orderBy: { segmentIndex: 'asc' } } } });
    expect(after.redactionVersion).toBe('redact-v2');
    expect(after.contentHash).toBe('a'.repeat(64));
    expect(after.transcriptText.replace(/\[[A-Z_]+\]/g, '').replace(/\D/g, '')).toBe('');
    expect(after.segments.map((s) => s.text)).toEqual(['my number is [PHONE] and card [CARD]', 'the card is [CARD]', 'go on', '[CARD]']);
    expect(after.segments[0]!.redactions).toEqual([
      { type: 'PHONE', start: 13, end: 20 },
      { type: 'CARD', start: 30, end: 36 },
    ]);
    for (const s of after.segments) expect(after.transcriptText.slice(s.charStart, s.charEnd)).toBe(s.text);
    expect(after.redactionCounts).toEqual({ CARD: 3, PHONE: 1 });
    expect(await reredactConversations(db(), { organizationId: orgId })).toMatchObject({ scanned: 0, changed: 0 });
  });

  it('the new migrations apply on top of a populated milestone 1 database, and its rows stay valid', async () => {
    const name = `cie_test_mig_${randomBytes(4).toString('hex')}`;
    const url = new URL(inject('testDatabaseUrl'));
    url.pathname = `/${name}`;
    const dbRoot = fileURLToPath(new URL('../../../../packages/db/', import.meta.url));
    const cli = join(dbRoot, 'node_modules/prisma/build/index.js');
    const old = mkdtempSync(join(tmpdir(), 'cie-mig-'));
    await db().$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    const client = createPrismaClient(url.toString());
    try {
      // The schema as of commit 6d215d5: only the first two migrations.
      cpSync(join(dbRoot, 'prisma/schema.prisma'), join(old, 'schema.prisma'));
      for (const m of ['20261220000000_init', '20261220000100_agent_run_batch_tenant_fk', 'migration_lock.toml']) {
        cpSync(join(dbRoot, 'prisma/migrations', m), join(old, 'migrations', m), { recursive: true });
      }
      const deploy = (schema: string) =>
        execFileSync(process.execPath, [cli, 'migrate', 'deploy', '--schema', schema], { env: { ...process.env, DATABASE_URL: url.toString(), PRISMA_HIDE_UPDATE_MESSAGE: '1' }, stdio: 'pipe' });
      deploy(join(old, 'schema.prisma'));
      // Rows written by milestone 1 code, in the old shape.
      await client.$executeRawUnsafe(`INSERT INTO organizations (id, slug, name, updated_at) VALUES ('11111111-1111-4111-8111-111111111111', 'legacy', 'Legacy Org', now())`);
      await client.$executeRawUnsafe(`INSERT INTO ingestion_batches (id, organization_id, status, total_rows, accepted_count, schema_version, parser_version, redaction_version, updated_at, file_sha256)
        VALUES ('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', 'completed', 1, 1, 'cie.v1', 'parse-v1', 'redact-v1', now(), '${'b'.repeat(64)}')`);
      await client.$executeRawUnsafe(`INSERT INTO conversations (id, organization_id, batch_id, external_id, started_at, transcript_text, preview, segment_count, char_count, content_hash, redaction_version, schema_version, updated_at)
        VALUES ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'old-1', now(), 'call 415\u2011555\u20110134', 'call', 1, 18, '${'c'.repeat(64)}', 'redact-v1', 'cie.v1', now())`);
      await client.$executeRawUnsafe(`INSERT INTO transcript_segments (id, organization_id, conversation_id, segment_index, speaker, text, char_start, char_end)
        VALUES ('44444444-4444-4444-8444-444444444444', '11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', 0, 'customer', 'call 415\u2011555\u20110134', 0, 18)`);

      deploy(join(dbRoot, 'prisma/schema.prisma'));
      const applied = await client.$queryRaw<Array<{ migration_name: string }>>`SELECT migration_name FROM _prisma_migrations ORDER BY migration_name`;
      // Every committed migration applied on top of the old data, in order.
      const committed = readdirSync(join(dbRoot, 'prisma/migrations')).filter((m) => /^\d{14}_/.test(m)).sort();
      expect(committed.length).toBeGreaterThanOrEqual(6);
      expect(applied.map((m) => m.migration_name)).toEqual(committed);
      // Milestone 2 tables exist, empty, and the legacy run columns got their defaults.
      expect(await client.extraction.count()).toBe(0);
      expect(await client.outboxEvent.count()).toBe(0);
      expect(await client.agentRun.count()).toBe(0);
      const batch = await client.ingestionBatch.findUniqueOrThrow({ where: { id: '22222222-2222-4222-8222-222222222222' } });
      expect(batch).toMatchObject({ status: 'completed', receivedBytes: 0, receivedSha256: null, headSha256: null, heartbeatAt: null, retryOfBatchId: null });
      const segment = await client.transcriptSegment.findUniqueOrThrow({ where: { id: '44444444-4444-4444-8444-444444444444' } });
      expect(segment.redactions).toBeNull();
      // A run row written in the old shape gets the new budget counters with their defaults.
      await client.$executeRawUnsafe(`INSERT INTO agent_runs (id, organization_id, kind, idempotency_key, schema_version, updated_at, config)
        VALUES ('55555555-5555-4555-8555-555555555555', '11111111-1111-4111-8111-111111111111', 'analysis', 'legacy-key-01', 'analysis.v1', now(), '{}')`);
      expect((await client.agentRun.findUniqueOrThrow({ where: { id: '55555555-5555-4555-8555-555555555555' } })).llmRequests).toBe(0);
      // The old rows can be brought up to the current redaction rules.
      expect(await reredactConversations(client)).toMatchObject({ scanned: 1, changed: 1, added: { PHONE: 1 } });
      expect((await client.conversation.findUniqueOrThrow({ where: { id: '33333333-3333-4333-8333-333333333333' } })).transcriptText).toBe('call [PHONE]');
    } finally {
      await client.$disconnect();
      rmSync(old, { recursive: true, force: true });
      if (/^cie_test_mig_[0-9a-f]{8}$/.test(name)) await db().$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  }, 120_000);
});

describe('B-crash: a client disconnect after a complete upload', () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children) child.kill();
  });

  it('defect: the API process survives (an unhandled stream error used to throw) and the batch still settles', async () => {
    const port = 4800 + Math.floor(Math.random() * 300);
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: inject('testDatabaseUrl'), API_HOST: '127.0.0.1', API_PORT: String(port), DEMO_LOGIN_ENABLED: 'true', LOG_LEVEL: 'warn', RATE_LIMIT_MAX: '10000', RATE_LIMIT_UPLOADS_PER_MIN: '10000', RATE_LIMIT_LOGINS_PER_MIN: '10000' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    children.push(child);
    // Kept so a failed start says why (configuration errors name variables, never values).
    let stderr = '';
    child.stderr?.on('data', (c: Buffer) => (stderr = (stderr + c.toString('utf8')).slice(-4_000)));
    let exitCode: number | null | undefined;
    child.once('exit', (code) => (exitCode = code));
    const health = () => fetch(`http://127.0.0.1:${port}/health/live`).then((r) => r.status).catch(() => 0);
    expect(await waitFor(health, (s) => s === 200 || exitCode !== undefined, 60_000), `API did not start (exit ${exitCode}): ${stderr}`).toBe(200);
    const bearer = ((await (await fetch(`http://127.0.0.1:${port}/v1/auth/demo-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: HARBOR.analyst, issueBearerToken: true }) })).json()) as { token: string }).token;

    // Hold the batch insert for 2 s, so the client disconnects after the route created its source
    // stream but before the pipeline started reading it: in that gap nothing listened for 'error' on
    // the stream, so destroying it on disconnect raised an unhandled error that ended the process.
    await db().$executeRawUnsafe(`CREATE OR REPLACE FUNCTION crash_hold() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(2); RETURN NEW; END $$ LANGUAGE plpgsql`);
    await db().$executeRawUnsafe(`CREATE TRIGGER crash_hold BEFORE INSERT ON ingestion_batches FOR EACH ROW EXECUTE FUNCTION crash_hold()`);
    try {
      for (let k = 0; k < 3; k++) {
        const up = openUpload(port, bearer, `crash-key-000${k}`);
        await up.write(jsonl(rows(`crash${k}`, 300)));
        await up.finish();
        await new Promise((r) => setTimeout(r, 700)); // inside the held insert
        up.abort();
        await up.response;
        await new Promise((r) => setTimeout(r, 2_000));
        expect(exitCode, `the API process exited after disconnect ${k}`).toBeUndefined();
      }
    } finally {
      await db().$executeRawUnsafe('DROP TRIGGER IF EXISTS crash_hold ON ingestion_batches');
      await db().$executeRawUnsafe('DROP FUNCTION IF EXISTS crash_hold()');
    }
    expect(exitCode).toBeUndefined();
    expect(await health()).toBe(200);
    for (let k = 0; k < 3; k++) {
      const batch = await waitFor(() => batchByKey(`crash-key-000${k}`), (b) => b !== null && b.status !== 'processing' && b.status !== 'received');
      expect(['completed', 'failed']).toContain(batch!.status);
      expect(batch!.acceptedCount).toBe(await committed(batch!.id));
    }
  }, 90_000);
});
