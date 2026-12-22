#!/usr/bin/env node
/**
 * Backs up the database of a compose stack to backups/<database>-<time>.dump, with its checksum.
 *   node scripts/backup.mjs [--container cie-prod-postgres-1] [--database cie] [--out backups]
 * The dump is consistent (one snapshot) and taken while the system runs. It contains customer
 * conversations: store it encrypted and limit who can read it. Redis needs no backup: the queue is
 * rebuilt from the database. Uploads waiting for a worker are not included.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { container: { type: 'string', default: 'cie-prod-postgres-1' }, database: { type: 'string', default: 'cie' }, user: { type: 'string', default: 'cie' }, out: { type: 'string', default: 'backups' } } });
for (const v of [values.container, values.database, values.user]) if (!/^[A-Za-z0-9_.-]{1,100}$/.test(v)) throw new Error(`not a valid name: ${v}`);
mkdirSync(values.out, { recursive: true, mode: 0o700 });
const file = join(values.out, `${values.database}-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`);
const hash = createHash('sha256');
let bytes = 0;
const dump = spawn('docker', ['exec', values.container, 'pg_dump', '--username', values.user, '--format=custom', '--no-owner', '--no-privileges', values.database], { stdio: ['ignore', 'pipe', 'inherit'] });
const exited = new Promise((resolve) => dump.once('close', resolve));
try {
  await pipeline(dump.stdout, new Transform({ transform(c, _e, cb) { hash.update(c); bytes += c.length; cb(null, c); } }), createWriteStream(`${file}.partial`, { mode: 0o600 }));
  if ((await exited) !== 0) throw new Error('pg_dump failed; no backup was written');
  renameSync(`${file}.partial`, file);
} catch (error) {
  rmSync(`${file}.partial`, { force: true });
  throw error;
}
writeFileSync(`${file}.sha256`, `${hash.digest('hex')}  ${basename(file)}\n`);
console.log(`${file} (${bytes} bytes)`);
