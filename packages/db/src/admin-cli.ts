/**
 * Creates an organization and a one-time invitation for its first administrator:
 *   pnpm auth:create-organization --slug acme --name "Acme" --email root@acme.example --display-name "Root"
 * Prints the invitation token once. No password is typed on the command line, where it would be
 * visible to other processes and kept in shell history.
 */
import { parseArgs } from 'node:util';
import { bootstrapOrganization } from './accounts';
import { createPrismaClient } from './client';

const { values } = parseArgs({ options: { slug: { type: 'string' }, name: { type: 'string' }, email: { type: 'string' }, 'display-name': { type: 'string' } } });
const missing = (['slug', 'name', 'email', 'display-name'] as const).filter((k) => !values[k]);
if (missing.length || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(values.slug ?? '') || !/^[^\s@]+@[^\s@]+$/.test(values.email ?? '')) {
  console.error(`Usage: pnpm auth:create-organization --slug acme --name "Acme" --email root@acme.example --display-name "Root"${missing.length ? `\nMissing: ${missing.join(', ')}` : ''}`);
  process.exit(2);
}
const prisma = createPrismaClient(process.env.DATABASE_URL);
try {
  const r = await bootstrapOrganization(prisma, { slug: values.slug!, name: values.name!, email: values.email!, displayName: values['display-name']! });
  process.stdout.write(`Organization created. Open the web app at /invitation#${r.token} to choose a password (valid until ${r.expiresAt.toISOString()}). This token is shown once.\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'failed');
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
