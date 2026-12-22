/**
 * Regression tests from the milestone 1 adversarial audit (API + PostgreSQL). Each test states the
 * expected behaviour. They were written against commit 6d215d5 without changing production code,
 * so some fail until the matching defect is fixed or the policy is decided.
 *
 * Every test runs against the throwaway database that global-setup creates for this run.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { createTestApp, db, get, HARBOR, jsonl, login, resetData, row, upload, type BatchJson, type TestApp } from './helpers';

let t: TestApp;
let token: string;
let orgId: string;

beforeEach(async () => {
  await resetData();
  t = await createTestApp();
  token = await login(t.app, HARBOR.analyst);
  const me = await get(t.app, token, '/v1/me');
  orgId = me.json<{ organization: { id: string } }>().organization.id;
});

afterEach(async () => {
  await t.app.close();
});

const rows = (prefix: string, n: number, extra: (i: number) => object = () => ({})) =>
  Array.from({ length: n }, (_, i) => row(`${prefix}-${i}`, `Agent: Hello caller ${i}.\nCustomer: I have a question about bill ${i}.`, extra(i)));

const batchOf = (body: string) => (JSON.parse(body) as { batch: BatchJson & { redactions: Record<string, number> } }).batch;

async function committed(batchId: string): Promise<number> {
  return db().conversation.count({ where: { batchId } });
}

async function batchByKey(key: string) {
  return db().ingestionBatch.findUnique({ where: { organizationId_idempotencyKey: { organizationId: orgId, idempotencyKey: key } } });
}

async function waitFor<T>(probe: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await probe();
  while (!ok(value) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    value = await probe();
  }
  return value;
}

/** A multipart upload over a real socket, written in parts, so a test can act between parts. */
function openUpload(port: number, bearer: string, idempotencyKey: string, fileName = 'slow.jsonl') {
  const boundary = `----cie-audit-${randomUUID()}`;
  const req = httpRequest({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/v1/ingestion/batches',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      authorization: `Bearer ${bearer}`,
      'idempotency-key': idempotencyKey,
    },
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

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ host: '127.0.0.1', port: 0 });
  return (app.server.address() as AddressInfo).port;
}

describe('INT-01 simultaneous different-file uploads with the same Idempotency-Key', () => {
  it('exactly one upload wins; the other gets 409, never a 2xx replay of a different file', async () => {
    for (let round = 0; round < 3; round++) {
      const key = `same-key-different-files-${round}`;
      const [a, b] = await Promise.all([
        upload(t.app, { token, fileName: 'a.jsonl', content: jsonl(rows(`a${round}`, 300)), idempotencyKey: key }),
        upload(t.app, { token, fileName: 'b.jsonl', content: jsonl(rows(`b${round}`, 300)), idempotencyKey: key }),
      ]);
      expect([a.statusCode, b.statusCode].sort(), `round ${round}`).toEqual([201, 409]);
    }
  });
});

describe('INT-02 replaying a key whose batch failed', () => {
  const binary = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x00]);

  it('a different, valid file under the key of a failed batch is not answered with a 2xx replay', async () => {
    const first = await upload(t.app, { token, fileName: 'x.jsonl', content: binary, idempotencyKey: 'failed-then-valid' });
    expect(first.statusCode).toBe(415);
    const second = await upload(t.app, { token, fileName: 'x.jsonl', content: jsonl(rows('valid', 3)), idempotencyKey: 'failed-then-valid' });
    expect(second.statusCode).not.toBe(200);
    expect(second.statusCode).not.toBe(201);
  });

  it('replaying the same failing file returns the original error status, not 200', async () => {
    const first = await upload(t.app, { token, fileName: 'x.jsonl', content: binary, idempotencyKey: 'failed-twice' });
    const second = await upload(t.app, { token, fileName: 'x.jsonl', content: binary, idempotencyKey: 'failed-twice' });
    expect(second.statusCode).toBe(first.statusCode);
  });
});

describe('INT-03 failure after earlier chunks committed', () => {
  it('a database error in chunk 2 leaves batch counters that match the rows actually committed', async () => {
    const client = db();
    await client.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION audit_fail_insert() RETURNS trigger AS $$
      BEGIN
        IF NEW.external_id = 'audit-trigger-fail' THEN RAISE EXCEPTION 'simulated database failure'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await client.$executeRawUnsafe(
      'CREATE TRIGGER audit_fail BEFORE INSERT ON conversations FOR EACH ROW EXECUTE FUNCTION audit_fail_insert()',
    );
    try {
      const data = rows('dbfail', 300);
      data[279] = row('audit-trigger-fail');
      const res = await upload(t.app, { token, fileName: 'dbfail.jsonl', content: jsonl(data) });
      expect.soft(res.statusCode).toBe(500);
      const batch = await client.ingestionBatch.findFirstOrThrow({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' } });
      expect.soft(batch.status).toBe('failed');
      const stored = await committed(batch.id);
      expect.soft(stored, 'first chunk of 250 rows was committed').toBe(250);
      expect.soft(batch.acceptedCount, 'batch accepted counter vs committed rows').toBe(stored);
    } finally {
      await client.$executeRawUnsafe('DROP TRIGGER IF EXISTS audit_fail ON conversations');
      await client.$executeRawUnsafe('DROP FUNCTION IF EXISTS audit_fail_insert()');
    }
  });

  it('one row with a segments[] speaker of "constructor" does not fail the whole batch', async () => {
    const data: object[] = rows('ctor', 300);
    data[279] = { external_id: 'ctor-speaker', started_at: '2026-10-01T10:00:00Z', segments: [{ speaker: 'constructor', text: 'Hello there' }] };
    const res = await upload(t.app, { token, fileName: 'ctor.jsonl', content: jsonl(data) });
    expect(res.statusCode).toBe(201);
    expect(batchOf(res.body).counts.accepted).toBe(300);
  });

  it('a failed chunk does not write transcript text into the error log', async () => {
    const data: object[] = rows('leak', 300);
    data[278] = row('leak-phrase', 'Customer: my distinctive phrase is zebra quartz lantern.');
    data[279] = { external_id: 'leak-ctor', started_at: '2026-10-01T10:00:00Z', segments: [{ speaker: 'constructor', text: 'Hello there' }] };
    await upload(t.app, { token, fileName: 'leak.jsonl', content: jsonl(data) });
    const joined = t.logs.join('');
    expect.soft(joined).not.toContain('zebra quartz lantern');
    expect.soft(joined).not.toContain('Hello there');
  });

  it('an emoji at the 1500-character split point is stored intact', async () => {
    const emoji = '\u{1F600}';
    const res = await upload(t.app, { token, fileName: 'emoji.jsonl', content: jsonl([row('emoji-edge', `Customer: ${'a'.repeat(1499)}${emoji}`)]) });
    expect(res.statusCode).toBe(201);
    const stored = await db().conversation.findFirst({ where: { organizationId: orgId, externalId: 'emoji-edge' } });
    expect(stored?.transcriptText).toContain(emoji);
    expect(stored?.transcriptText).not.toContain('\uFFFD');
  });
});

describe('INT-04 client cancellation mid-upload', () => {
  it('an aborted upload ends as a failed batch whose counters match the committed rows', async () => {
    const port = await listen(t.app);
    const up = openUpload(port, token, 'cancel-mid-upload');
    await up.write(jsonl(rows('cancel', 260)));
    const batch = await waitFor(() => batchByKey('cancel-mid-upload'), (b) => b !== null);
    await waitFor(() => committed(batch!.id), (n) => n >= 250);
    up.abort();
    await up.response;
    const after = await waitFor(() => batchByKey('cancel-mid-upload'), (b) => b?.status !== 'processing', 10_000);
    expect.soft(after?.status, 'status 10 s after the client aborted').toBe('failed');
    expect.soft(after?.acceptedCount, 'accepted counter vs committed rows').toBe(await committed(batch!.id));
  });
});

describe('INT-05 role revocation during an upload', () => {
  it('rows sent after the uploader loses access are not ingested', async () => {
    const port = await listen(t.app);
    const up = openUpload(port, token, 'revoke-mid-upload');
    await up.write(jsonl(rows('revoke-a', 260)));
    const batch = await waitFor(() => batchByKey('revoke-mid-upload'), (b) => b !== null);
    await waitFor(() => committed(batch!.id), (n) => n >= 250);
    const user = await db().user.findUniqueOrThrow({ where: { email: HARBOR.analyst } });
    await db().membership.deleteMany({ where: { userId: user.id, organizationId: orgId } });
    await up.write(jsonl(rows('revoke-b', 260)));
    await up.finish();
    const res = await up.response;
    const stored = await committed(batch!.id);
    expect({ response: 'status' in res ? res.status : res.error, stored }).toEqual({ response: 403, stored: 250 });
  });
});

describe('INT-06 process killed during ingestion, then restarted', () => {
  const children: ChildProcess[] = [];
  afterAll(() => {
    for (const child of children) child.kill();
  });

  function startApi(port: number): ChildProcess {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: inject('testDatabaseUrl'),
        API_HOST: '127.0.0.1',
        API_PORT: String(port),
        DEMO_LOGIN_ENABLED: 'true',
        LOG_LEVEL: 'warn',
        // Remediation (D2): a short lease so the killed process's batch expires within this test's
        // wait. Production default is 30 s. Assertions are unchanged.
        INGEST_LEASE_SECONDS: '2',
        RATE_LIMIT_MAX: '10000',
        RATE_LIMIT_UPLOADS_PER_MIN: '10000',
        RATE_LIMIT_LOGINS_PER_MIN: '10000',
      },
      stdio: 'ignore',
    });
    children.push(child);
    return child;
  }

  async function ready(port: number) {
    const up = await waitFor(
      () => fetch(`http://127.0.0.1:${port}/health/ready`).then((r) => r.status).catch(() => 0),
      (s) => s === 200,
      30_000,
    );
    if (up !== 200) throw new Error('API child did not become ready');
  }

  it('an interrupted batch does not stay "processing" after a restart, and a same-key retry is not handed the dead batch', async () => {
    const port = 4300 + Math.floor(Math.random() * 400);
    const first = startApi(port);
    await ready(port);
    const loginRes = await fetch(`http://127.0.0.1:${port}/v1/auth/demo-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: HARBOR.analyst, issueBearerToken: true }),
    });
    const bearer = ((await loginRes.json()) as { token: string }).token;

    const up = openUpload(port, bearer, 'killed-mid-upload');
    const data = jsonl(rows('killed', 600));
    await up.write(data.slice(0, Math.floor(data.length / 2)));
    const batch = await waitFor(() => batchByKey('killed-mid-upload'), (b) => b !== null);
    await waitFor(() => committed(batch!.id), (n) => n >= 250);
    const exited = new Promise((resolve) => first.once('exit', resolve));
    first.kill('SIGKILL');
    await exited;
    await up.response;

    startApi(port);
    await ready(port);
    await new Promise((r) => setTimeout(r, 2_000));
    const afterRestart = await batchByKey('killed-mid-upload');
    expect.soft(await committed(batch!.id), 'rows committed before the kill').toBeGreaterThanOrEqual(250);
    expect.soft(afterRestart?.status, 'status after restart').not.toBe('processing');

    const retry = openUpload(port, bearer, 'killed-mid-upload');
    await retry.write(data);
    await retry.finish();
    const res = await retry.response;
    const retried = 'status' in res ? `${res.status} ${(JSON.parse(res.body) as { batch?: { status: string } }).batch?.status}` : res.error;
    expect.soft(retried, 'same-key retry after restart').not.toMatch(/processing/);
  }, 90_000);
});

describe('INT-07 overlapping uploads', () => {
  it('two concurrent uploads of the same rows in opposite order both complete (no deadlock)', async () => {
    for (let round = 0; round < 3; round++) {
      const data = rows(`ov${round}`, 250);
      const [a, b] = await Promise.all([
        upload(t.app, { token, fileName: 'asc.jsonl', content: jsonl(data) }),
        upload(t.app, { token, fileName: 'desc.jsonl', content: jsonl([...data].reverse()) }),
      ]);
      expect([a.statusCode, b.statusCode], `round ${round}: ${a.body.slice(0, 120)} | ${b.body.slice(0, 120)}`).toEqual([201, 201]);
      const [ba, bb] = [batchOf(a.body), batchOf(b.body)];
      expect(ba.counts.accepted + bb.counts.accepted).toBe(250);
      expect(ba.counts.duplicates + bb.counts.duplicates).toBe(250);
    }
  });
});

describe('INT-08 keyset pagination with identical timestamps', () => {
  it('pages through 25 conversations that share one started_at without skipping or repeating', async () => {
    const res = await upload(t.app, { token, fileName: 'same-time.jsonl', content: jsonl(rows('same-ts', 25)) });
    expect(res.statusCode).toBe(201);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const url: string = `/v1/conversations?limit=7${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const body: { items: { externalId: string }[]; nextCursor: string | null } = (await get(t.app, token, url)).json();
      seen.push(...body.items.map((c) => c.externalId));
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
  });
});

describe('INT-09 search treats LIKE wildcards literally', () => {
  beforeEach(async () => {
    const res = await upload(t.app, {
      token,
      fileName: 'wild.jsonl',
      content: jsonl([
        row('w-pct', 'Agent: You get 50% off this month.'),
        row('w-under', 'Agent: Use the code SAVE_NOW at checkout.'),
        row('w-plain', 'Agent: Order 1007 shipped. THE NEW plan starts soon.'),
      ]),
    });
    expect(res.statusCode).toBe(201);
  });

  it.each([
    ['0%', ['w-pct']],
    ['E_N', ['w-under']],
    ['%%', []],
    ['__', []],
  ])('q=%s matches only literal text', async (q, expected) => {
    const body: { items: { externalId: string }[] } = (await get(t.app, token, `/v1/conversations?q=${encodeURIComponent(q)}`)).json();
    expect(body.items.map((c) => c.externalId).sort()).toEqual(expected);
  });
});

describe('INT-10 redaction counters include metadata', () => {
  it('a phone number masked in the product field is counted in the batch and conversation', async () => {
    const res = await upload(t.app, {
      token,
      fileName: 'meta.jsonl',
      content: jsonl([row('meta-pii', 'Agent: Hello, how can I help?', { product: 'Callback 415-555-0134' })]),
    });
    expect(res.statusCode).toBe(201);
    const stored = await db().conversation.findFirstOrThrow({ where: { organizationId: orgId, externalId: 'meta-pii' } });
    expect(stored.product).toBe('Callback [PHONE]');
    expect(batchOf(res.body).redactions.PHONE).toBe(1);
  });
});

describe('INT-11 sensitive values used as external_id', () => {
  it('a card-shaped external_id is not returned by the rejections API', async () => {
    const res = await upload(t.app, {
      token,
      fileName: 'ext.jsonl',
      content: jsonl([{ external_id: '4111111111111111', started_at: 'not a date', transcript: 'Agent: Hi' }]),
    });
    const id = batchOf(res.body).id;
    const rej = await get(t.app, token, `/v1/ingestion/batches/${id}/rejections`);
    expect(rej.statusCode).toBe(200);
    expect(rej.body).not.toContain('4111111111111111');
  });

  it('an SSN-shaped external_id is not stored or listed verbatim', async () => {
    const res = await upload(t.app, { token, fileName: 'ext.jsonl', content: jsonl([row('123-45-6789')]) });
    expect(res.statusCode).toBe(201);
    const list = await get(t.app, token, '/v1/conversations');
    expect(list.body).not.toContain('123-45-6789');
  });
});

describe('INT-12 numbered speakers and dedupe', () => {
  it('re-uploading a conversation with swapped "Speaker N" labels is reported as a conflict', async () => {
    const original = row('spk', 'Speaker 1: I want to cancel.\nSpeaker 2: I can help with that.');
    const swapped = row('spk', 'Speaker 2: I want to cancel.\nSpeaker 1: I can help with that.');
    expect((await upload(t.app, { token, fileName: 'a.jsonl', content: jsonl([original]) })).statusCode).toBe(201);
    const second = await upload(t.app, { token, fileName: 'b.jsonl', content: jsonl([swapped]) });
    const counts = batchOf(second.body).counts;
    expect({ duplicates: counts.duplicates, rejected: counts.rejected }).toEqual({ duplicates: 0, rejected: 1 });
  });
});
