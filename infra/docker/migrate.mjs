/**
 * Collects what `prisma migrate deploy` needs, and nothing else: the Prisma CLI with its own
 * dependencies, the schema engine at a fixed place (PRISMA_SCHEMA_ENGINE_BINARY in the Dockerfile),
 * the schema and the migrations.
 *   node migrate.mjs <folder>
 */
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, symlinkSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const [out] = process.argv.slice(2);
if (!out) throw new Error('usage: migrate.mjs <folder>');
const store = realpathSync('/repo/node_modules/.pnpm');
const folderOf = (path) => relative(store, realpathSync(path)).split(sep)[0];
const root = folderOf('/repo/packages/db/node_modules/prisma');

const reached = new Set();
const visit = (folder) => {
  if (reached.has(folder)) return;
  reached.add(folder);
  const modules = join(store, folder, 'node_modules');
  for (const entry of readdirSync(modules)) {
    // Optional peers that the CLI does not use for migrations.
    if (entry.startsWith('.') || entry === 'typescript') continue;
    for (const name of entry.startsWith('@') ? readdirSync(join(modules, entry)).map((n) => join(entry, n)) : [entry]) if (existsSync(join(modules, name))) visit(folderOf(join(modules, name)));
  }
};
visit(root);

const target = join(out, 'node_modules/.pnpm');
mkdirSync(target, { recursive: true });
for (const folder of reached) cpSync(join(store, folder), join(target, folder), { recursive: true, verbatimSymlinks: true });
symlinkSync(join('.pnpm', root, 'node_modules/prisma'), join(out, 'node_modules/prisma'));
cpSync('/repo/packages/db/prisma', join(out, 'prisma'), { recursive: true });

const engines = join(target, [...reached].find((f) => f.startsWith('@prisma+engines@')) ?? '', 'node_modules/@prisma/engines');
const found = readdirSync(engines).filter((f) => /^schema-engine-/.test(f));
if (found.length !== 1) throw new Error(`expected one schema engine, found ${found.length}`);
renameSync(join(engines, found[0]), join(out, 'schema-engine'));
process.stdout.write(`migrate: ${reached.size} packages kept\n`);
