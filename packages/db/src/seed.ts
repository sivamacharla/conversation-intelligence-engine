import type { Role } from '@cie/contracts';
import type { PrismaClient } from '@prisma/client';

/** Fictional demo tenants. `.example` is a reserved domain, so no address here can be real. */
export const DEMO_TENANTS: ReadonlyArray<{
  slug: string;
  name: string;
  users: ReadonlyArray<{ email: string; displayName: string; role: Role }>;
}> = [
  {
    slug: 'harborview',
    name: 'Harborview Connect (demo)',
    users: [
      { email: 'analyst@harborview.example', displayName: 'Avery (analyst)', role: 'analyst' },
      { email: 'admin@harborview.example', displayName: 'Morgan (admin)', role: 'admin' },
      { email: 'approver@harborview.example', displayName: 'Riley (approver)', role: 'approver' },
      { email: 'viewer@harborview.example', displayName: 'Casey (viewer)', role: 'viewer' },
    ],
  },
  {
    slug: 'cedar-ridge',
    name: 'Cedar Ridge Utilities (demo)',
    users: [{ email: 'analyst@cedarridge.example', displayName: 'Jamie (analyst)', role: 'analyst' }],
  },
];

export interface SeededTenant {
  organizationId: string;
  slug: string;
  users: Record<string, { userId: string; role: Role }>;
}

/** Idempotent: safe to run repeatedly. */
export async function seedDemoTenants(prisma: PrismaClient): Promise<Record<string, SeededTenant>> {
  const out: Record<string, SeededTenant> = {};
  for (const tenant of DEMO_TENANTS) {
    const org = await prisma.organization.upsert({
      where: { slug: tenant.slug },
      update: { name: tenant.name },
      create: { slug: tenant.slug, name: tenant.name },
    });
    const users: SeededTenant['users'] = {};
    for (const u of tenant.users) {
      const user = await prisma.user.upsert({
        where: { email: u.email },
        update: { displayName: u.displayName, isDemo: true },
        create: { email: u.email, displayName: u.displayName, isDemo: true },
      });
      await prisma.membership.upsert({
        where: { organizationId_userId: { organizationId: org.id, userId: user.id } },
        update: { role: u.role },
        create: { organizationId: org.id, userId: user.id, role: u.role },
      });
      users[u.email] = { userId: user.id, role: u.role };
    }
    out[tenant.slug] = { organizationId: org.id, slug: tenant.slug, users };
  }
  return out;
}
