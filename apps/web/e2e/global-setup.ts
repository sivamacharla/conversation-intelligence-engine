import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { createPrismaClient, seedDemoTenants } from '@cie/db';
import { API_ORIGIN, API_PORT, PASSWORD_API_ORIGIN, PASSWORD_API_PORT, PASSWORD_WEB_ORIGIN, PASSWORD_WEB_PORT, WEB_ORIGIN, WEB_PORT } from './stack';

const root = fileURLToPath(new URL('../../../', import.meta.url));

function adminUrl(): URL {
  let url = process.env.TEST_DATABASE_URL;
  if (!url && existsSync(`${root}.env`)) url = parseEnv(readFileSync(`${root}.env`, 'utf8')).TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is not set (copy .env.example to .env).');
  const parsed = new URL(url);
  const name = parsed.pathname.replace(/^\//, '');
  if (!name.endsWith('_test')) throw new Error(`TEST_DATABASE_URL must name a database ending in _test (got "${name}").`);
  return parsed;
}

async function waitForOk(url: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await fetch(url).then((r) => r.status).catch(() => 0);
    if (status === 200) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${url} did not become ready`);
}

/**
 * Creates a throwaway database (migrated with `prisma migrate deploy`, seeded with the demo tenants),
 * then starts the API and the web dev server against it, twice: with demo and with password sign-in. Teardown stops both and drops only the
 * database created here.
 */
export default async function globalSetup() {
  const admin = adminUrl();
  const base = admin.pathname.replace(/^\//, '');
  const runDb = `${base}_e2e_${randomBytes(4).toString('hex')}`;
  const runUrl = new URL(admin);
  runUrl.pathname = `/${runDb}`;

  const adminClient = createPrismaClient(admin.toString());
  await adminClient.$executeRawUnsafe(`CREATE DATABASE "${runDb}"`);
  execFileSync(process.execPath, [`${root}packages/db/node_modules/prisma/build/index.js`, 'migrate', 'deploy'], {
    cwd: `${root}packages/db`,
    env: { ...process.env, DATABASE_URL: runUrl.toString(), PRISMA_HIDE_UPDATE_MESSAGE: '1' },
    stdio: 'pipe',
  });
  // Tests that inject database faults connect to the same throwaway database.
  process.env.CIE_E2E_DATABASE_URL = runUrl.toString();
  const runClient = createPrismaClient(runUrl.toString());
  await seedDemoTenants(runClient);
  await runClient.$disconnect();

  const startApi = (port: number, webOrigin: string, demo: boolean) =>
    spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: `${root}apps/api`,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: runUrl.toString(),
        API_HOST: '127.0.0.1',
        API_PORT: String(port),
        WEB_ORIGINS: webOrigin,
        DEMO_LOGIN_ENABLED: String(demo),
        LOG_LEVEL: 'warn',
        RATE_LIMIT_MAX: '10000',
        RATE_LIMIT_UPLOADS_PER_MIN: '10000',
        RATE_LIMIT_LOGINS_PER_MIN: '10000',
      },
      stdio: 'ignore',
    });
  const startWeb = (port: number, apiOrigin: string) =>
    spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
      cwd: `${root}apps/web`,
      env: { ...process.env, CIE_API_ORIGIN: apiOrigin },
      stdio: 'ignore',
    });
  const children: ChildProcess[] = [
    startApi(API_PORT, WEB_ORIGIN, true),
    startWeb(WEB_PORT, API_ORIGIN),
    startApi(PASSWORD_API_PORT, PASSWORD_WEB_ORIGIN, false),
    startWeb(PASSWORD_WEB_PORT, PASSWORD_API_ORIGIN),
  ];

  const teardown = async () => {
    for (const child of children) child.kill();
    try {
      if (process.env.CIE_KEEP_TEST_DB === '1') {
        console.warn(`kept e2e database ${runDb}`);
        return;
      }
      // Guard: only ever drop the database generated above.
      if (!new RegExp(`^${base}_e2e_[0-9a-f]{8}$`).test(runDb)) throw new Error('refusing to drop an unexpected database');
      await adminClient.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${runDb}" WITH (FORCE)`);
    } finally {
      await adminClient.$disconnect();
    }
  };

  try {
    await waitForOk(`${API_ORIGIN}/health/ready`);
    await waitForOk(`${WEB_ORIGIN}/`);
    await waitForOk(`${PASSWORD_API_ORIGIN}/health/ready`);
    await waitForOk(`${PASSWORD_WEB_ORIGIN}/`);
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}
