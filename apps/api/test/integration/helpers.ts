import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createPrismaClient, seedDemoTenants, type PrismaClient, type SeededTenant } from '@cie/db';
import { scrubPii } from '@cie/ingestion';
import { createLogger } from '@cie/observability';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { inject } from 'vitest';
import { buildApp } from '../../src/app';
import { loadConfig } from '../../src/config';

export const FIXTURES = fileURLToPath(new URL('../../../../fixtures/synthetic/', import.meta.url));
export const smokeJsonl = () => readFileSync(`${FIXTURES}smoke-100.jsonl`);
export const smokeCsv = () => readFileSync(`${FIXTURES}smoke-100.csv`);
export const smokeLabels = () =>
  readFileSync(`${FIXTURES}smoke-100.labels.jsonl`, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { row: number; external_id: string; expected: string; planted_pii: string[] });
export const smokeManifest = () =>
  JSON.parse(readFileSync(`${FIXTURES}smoke-100.manifest.json`, 'utf8')) as {
    expected: { accepted: number; duplicates: number; rejected: number; rejectedByCode: Record<string, number> };
  };

export const HARBOR = { analyst: 'analyst@harborview.example', admin: 'admin@harborview.example', viewer: 'viewer@harborview.example' };
export const CEDAR = { analyst: 'analyst@cedarridge.example' };

let prisma: PrismaClient | undefined;
export function db(): PrismaClient {
  prisma ??= createPrismaClient(inject('testDatabaseUrl'));
  return prisma;
}

/** Empties every table except the migration history, then seeds the demo tenants. */
export async function resetData(): Promise<Record<string, SeededTenant>> {
  const client = db();
  const tables = await client.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length) {
    await client.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  }
  return seedDemoTenants(client);
}

export interface TestApp {
  app: FastifyInstance;
  logs: string[];
}

export async function createTestApp(env: Record<string, string> = {}): Promise<TestApp> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: inject('testDatabaseUrl'),
    DEMO_LOGIN_ENABLED: 'true',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: '10000',
    RATE_LIMIT_UPLOADS_PER_MIN: '10000',
    RATE_LIMIT_LOGINS_PER_MIN: '10000',
    RATE_LIMIT_ANALYSIS_RUNS_PER_MIN: '10000',
    RATE_LIMIT_CHAT_PER_MIN: '10000',
    ...env,
  });
  const logs: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, cb) {
      logs.push(chunk.toString('utf8'));
      cb();
    },
  });
  const logger = createLogger({ name: 'cie-api-test', level: 'info', scrub: scrubPii, destination });
  const app = await buildApp({ config, prisma: db(), logger });
  await app.ready();
  return { app, logs };
}

export async function login(app: FastifyInstance, email: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/demo-login', payload: { email, issueBearerToken: true } });
  if (res.statusCode !== 200) throw new Error(`login failed for ${email}: ${res.statusCode} ${res.body}`);
  return res.json<{ token: string }>().token;
}

export function multipartBody(fileName: string, content: Buffer | string, field = 'file') {
  const boundary = `----cie-test-${randomUUID()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'), tail]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

export interface UploadOptions {
  token: string;
  fileName: string;
  content: Buffer | string;
  idempotencyKey?: string;
  field?: string;
}

export async function upload(app: FastifyInstance, o: UploadOptions): Promise<LightMyRequestResponse> {
  const body = multipartBody(o.fileName, o.content, o.field);
  return app.inject({
    method: 'POST',
    url: '/v1/ingestion/batches',
    payload: body.payload,
    headers: {
      ...body.headers,
      authorization: `Bearer ${o.token}`,
      ...(o.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : {}),
    },
  });
}

export function get(app: FastifyInstance, token: string, url: string) {
  return app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
}

export interface BatchJson {
  id: string;
  status: string;
  counts: { totalRows: number; accepted: number; duplicates: number; rejected: number; segments: number };
  fileName: string | null;
  error: { code: string; message: string } | null;
}

export function jsonl(rows: unknown[]): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

export function row(externalId: string, transcript = 'Agent: Hello, how can I help?\nCustomer: My bill is wrong.', extra: object = {}) {
  return { external_id: externalId, started_at: '2026-10-01T10:00:00Z', product: 'Mobile Plans', transcript, ...extra };
}
