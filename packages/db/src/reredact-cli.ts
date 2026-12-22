// Re-applies the current redactor to conversations stored under an older redaction version.
//   pnpm db:reredact            (all organizations)
//   pnpm db:reredact -- <orgId> (one organization)
import { createPrismaClient } from './client';
import { reredactConversations } from './reredact';

async function main() {
  const prisma = createPrismaClient();
  try {
    const organizationId = process.argv[2];
    const result = await reredactConversations(prisma, organizationId ? { organizationId } : {});
    console.log(`re-redacted: scanned ${result.scanned}, changed ${result.changed}, masks added ${JSON.stringify(result.added)}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.name : 'error');
  process.exit(1);
});
