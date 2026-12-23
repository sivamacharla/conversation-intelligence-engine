/**
 * Prepares a managed database (such as RDS) and migrates it. In the Docker Compose stack the role is
 * created by infra/postgres/prod-init when the volume is new; a managed database has no such hook, so
 * the migration task runs this instead of `prisma migrate deploy`:
 *   node setup-database.mjs
 * It can be run any number of times. DATABASE_URL is the owner's, APP_DB_PASSWORD the services'.
 */
import { spawnSync } from 'node:child_process';

const prisma = 'node_modules/prisma/build/index.js';
const password = process.env.APP_DB_PASSWORD ?? '';
// Written into SQL below, where a statement parameter is not possible. Only this form is accepted, so
// there is nothing to escape. The generated passwords have it.
if (!/^[A-Za-z0-9]{24,128}$/.test(password)) throw new Error('APP_DB_PASSWORD must be 24 to 128 letters and digits');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');

const sql = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'cie_app') THEN CREATE ROLE cie_app LOGIN; END IF;
END $$;
ALTER ROLE cie_app PASSWORD '${password}';
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO cie_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cie_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO cie_app;
`;

function run(args, input) {
  // The statement goes through standard input: arguments are visible to every process on the host.
  const r = spawnSync(process.execPath, [prisma, ...args], { input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], encoding: 'utf8' });
  const text = `${r.stdout ?? ''}${r.stderr ?? ''}`.replaceAll(password, '[hidden]');
  if (text.trim()) process.stdout.write(`${text.trim()}\n`);
  if (r.status !== 0) throw new Error(`prisma ${args[0]} ${args[1]} failed`);
}

run(['db', 'execute', '--stdin', '--schema', 'prisma/schema.prisma'], sql);
process.stdout.write('role cie_app is ready\n');
run(['migrate', 'deploy']);
