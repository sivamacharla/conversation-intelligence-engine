#!/usr/bin/env node
/**
 * Restores a backup into a NEW database next to the current one and checks it. It never overwrites:
 * switching over (DATABASE_URL, or renaming the databases) is a separate, deliberate step, described
 * in docs/DEPLOYMENT.md.
 *   node scripts/restore.mjs backups/cie-….dump --as cie_restored [--container cie-prod-postgres-1] [--app-role cie_app]
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { container: { type: 'string', default: 'cie-prod-postgres-1' }, as: { type: 'string' }, user: { type: 'string', default: 'cie' }, 'app-role': { type: 'string' } } });
const [file] = positionals;
if (!file || !values.as) throw new Error('usage: restore.mjs <backup file> --as <new database name>');
if (!/^[a-z][a-z0-9_]{0,62}$/.test(values.as)) throw new Error('--as must be lower-case letters, digits and underscores');
for (const v of [values.container, values.user, values['app-role'] ?? 'x']) if (!/^[A-Za-z0-9_.-]{1,100}$/.test(v)) throw new Error(`not a valid name: ${v}`);

if (!existsSync(`${file}.sha256`)) throw new Error(`${file}.sha256 is missing; the backup cannot be checked`);
const hash = createHash('sha256');
for await (const chunk of createReadStream(file)) hash.update(chunk);
if (hash.digest('hex') !== readFileSync(`${file}.sha256`, 'utf8').split(/\s/)[0]) throw new Error('The backup does not match its checksum. Nothing was restored.');

const psql = (database, sql) => execFileSync('docker', ['exec', values.container, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', values.user, '-d', database, '-tAc', sql], { encoding: 'utf8' }).trim();
if (psql('postgres', `SELECT 1 FROM pg_database WHERE datname = '${values.as}'`)) throw new Error(`Database ${values.as} already exists. Choose another name; nothing is overwritten.`);
psql('postgres', `CREATE DATABASE "${values.as}"`);
const restore = spawn('docker', ['exec', '-i', values.container, 'pg_restore', '--username', values.user, '--dbname', values.as, '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction'], { stdio: ['pipe', 'inherit', 'inherit'] });
const exited = new Promise((resolve) => restore.once('close', resolve));
await pipeline(createReadStream(file), restore.stdin).catch(() => undefined);
if ((await exited) !== 0) throw new Error(`pg_restore failed; ${values.as} is empty (one transaction) and can be dropped`);
const role = values['app-role'];
if (role) {
  psql(values.as, `REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO "${role}"; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}"; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${role}"; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${role}"`);
}
psql(values.as, 'ANALYZE');
const unfinished = psql(values.as, 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL');
if (unfinished !== '0') throw new Error('The restored database has unfinished migrations');
console.log(`restored into ${values.as}: ${psql(values.as, 'SELECT count(*) FROM _prisma_migrations')} migrations, ${psql(values.as, 'SELECT count(*) FROM organizations')} organizations, ${psql(values.as, 'SELECT count(*) FROM conversations')} conversations`);
