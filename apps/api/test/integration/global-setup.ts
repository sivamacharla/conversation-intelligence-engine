import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { createPrismaClient } from '@cie/db';
import type { TestProject } from 'vitest/node';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

declare module 'vitest' {
  export interface ProvidedContext {
    testDatabaseUrl: string;
  }
}

function adminUrl(): URL {
  let url = process.env.TEST_DATABASE_URL;
  if (!url && existsSync(`${root}.env`)) url = parseEnv(readFileSync(`${root}.env`, 'utf8')).TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is not set (copy .env.example to .env).');
  const parsed = new URL(url);
  const name = parsed.pathname.replace(/^\//, '');
  if (!name.endsWith('_test')) throw new Error(`TEST_DATABASE_URL must name a database ending in _test (got "${name}").`);
  return parsed;
}

/**
 * Each run gets its own new database, built only from the committed migrations with
 * `prisma migrate deploy`. Nothing that existed before the run is reset or dropped; teardown drops
 * only the database this run created (set CIE_KEEP_TEST_DB=1 to keep it for debugging).
 */
export default async function setup(project: TestProject) {
  const admin = adminUrl();
  const base = admin.pathname.replace(/^\//, '');
  const runDb = `${base}_run_${randomBytes(4).toString('hex')}`;
  const runUrl = new URL(admin);
  runUrl.pathname = `/${runDb}`;

  const adminClient = createPrismaClient(admin.toString());
  await adminClient.$executeRawUnsafe(`CREATE DATABASE "${runDb}"`);

  const prismaCli = `${root}packages/db/node_modules/prisma/build/index.js`;
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: `${root}packages/db`,
    env: { ...process.env, DATABASE_URL: runUrl.toString(), PRISMA_HIDE_UPDATE_MESSAGE: '1' },
    stdio: 'pipe',
  });
  project.provide('testDatabaseUrl', runUrl.toString());

  return async () => {
    try {
      if (process.env.CIE_KEEP_TEST_DB === '1') {
        console.warn(`kept test database ${runDb}`);
        return;
      }
      // Guard: only ever drop the database generated above.
      if (!new RegExp(`^${base}_run_[0-9a-f]{8}$`).test(runDb)) throw new Error('refusing to drop an unexpected database');
      await adminClient.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${runDb}" WITH (FORCE)`);
    } finally {
      await adminClient.$disconnect();
    }
  };
}
