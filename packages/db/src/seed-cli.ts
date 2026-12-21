// Seeds demo tenants and users. With --with-demo-data it also ingests the committed synthetic
// smoke dataset into the first tenant, through the same ingestion path the API uses.
import { createReadStream, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@cie/ingestion';
import { createPrismaClient } from './client';
import { runIngestionBatch } from './ingestion-service';
import { getBatch } from './queries';
import { seedDemoTenants } from './seed';

const FIXTURE = fileURLToPath(new URL('../../../fixtures/synthetic/smoke-100.jsonl', import.meta.url));

async function main() {
  const prisma = createPrismaClient();
  try {
    const tenants = await seedDemoTenants(prisma);
    for (const t of Object.values(tenants)) {
      console.log(`tenant ${t.slug}: ${Object.keys(t.users).length} demo user(s)`);
    }
    if (process.argv.includes('--with-demo-data')) {
      if (!existsSync(FIXTURE)) throw new Error(`fixture not found: ${FIXTURE} (run pnpm fixtures:generate)`);
      const harborview = tenants.harborview!;
      const analyst = harborview.users['analyst@harborview.example']!;
      const { batchId, replayed } = await runIngestionBatch(prisma, {
        organizationId: harborview.organizationId,
        userId: analyst.userId,
        fileName: 'smoke-100.jsonl',
        source: createReadStream(FIXTURE),
        limits: DEFAULT_LIMITS,
        idempotencyKey: 'seed-smoke-100-v1',
      });
      const batch = await getBatch(prisma, harborview.organizationId, batchId);
      console.log(`demo batch ${batchId} (${replayed ? 'already present' : 'ingested'}): ${JSON.stringify(batch?.counts)}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
