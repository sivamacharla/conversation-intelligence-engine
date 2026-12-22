/**
 * Finishes a production install for one app: copies in the generated Prisma client (generating it needs
 * the CLI) and removes what the running service never uses. That is mainly the Prisma CLI, which is
 * installed as a peer of the client and carries the advisories listed in docs/SECURITY.md.
 *   node prune.mjs <folder> <app>
 */
import { cpSync, existsSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const [out, app] = process.argv.slice(2);
if (!out || !app) throw new Error('usage: prune.mjs <folder> <app>');
const store = '/repo/node_modules/.pnpm';
const clientOf = (dir) => readdirSync(dir).find((d) => d.startsWith('@prisma+client@'));
const generated = join(store, clientOf(store) ?? '', 'node_modules/.prisma');
if (!existsSync(join(generated, 'client/schema.prisma'))) throw new Error('the Prisma client was not generated');
const pnpm = join(out, 'node_modules/.pnpm');
const target = clientOf(pnpm);
if (!target) throw new Error('the Prisma client is not installed');
cpSync(generated, join(pnpm, target, 'node_modules/.prisma'), { recursive: true });
// A fixed place for the query engine (PRISMA_QUERY_ENGINE_LIBRARY in the Dockerfile).
const client = join(pnpm, target, 'node_modules/.prisma/client');
const engines = readdirSync(client).filter((f) => /^libquery_engine-.+\.so\.node$/.test(f));
if (engines.length !== 1) throw new Error(`expected one query engine, found ${engines.length}`);
renameSync(join(client, engines[0]), join(out, 'prisma-engine.so.node'));
// The workspace packages are bundled into dist.
rmSync(join(out, 'packages'), { recursive: true, force: true });
rmSync(join(out, 'apps', app, 'node_modules/@cie'), { recursive: true, force: true });
for (const d of readdirSync(join(out, 'apps'))) if (d !== app) rmSync(join(out, 'apps', d), { recursive: true, force: true });

// Keep only packages reachable from the app. The client's peers `prisma` (the CLI) and `typescript`
// are not followed, which drops them and everything only they need.
const reached = new Set();
const visit = (modules) => {
  if (!existsSync(modules)) return;
  for (const entry of readdirSync(modules)) {
    if (entry.startsWith('.') || entry === 'prisma' || entry === 'typescript') continue;
    const names = entry.startsWith('@') ? readdirSync(join(modules, entry)).map((n) => join(entry, n)) : [entry];
    for (const name of names) {
      if (!existsSync(join(modules, name))) continue;
      const dir = relative(realpathSync(pnpm), realpathSync(join(modules, name))).split(sep)[0];
      if (dir.startsWith('.') || reached.has(dir)) continue;
      reached.add(dir);
      visit(join(pnpm, dir, 'node_modules'));
    }
  }
};
visit(join(out, 'apps', app, 'node_modules'));
if (!reached.has(target)) throw new Error('the Prisma client is not reachable from the app');
let removed = 0;
for (const d of readdirSync(pnpm)) {
  if (reached.has(d) || d === 'node_modules' || d === 'lock.yaml') continue;
  rmSync(join(pnpm, d), { recursive: true, force: true });
  removed++;
}
process.stdout.write(`${app}: ${reached.size} packages kept, ${removed} removed\n`);
