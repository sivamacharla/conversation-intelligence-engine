import { z } from 'zod';

export const ROLES = ['admin', 'analyst', 'approver', 'viewer'] as const;
export const Role = z.enum(ROLES);
export type Role = z.infer<typeof Role>;

/** Server-side permission table. The UI may hide controls, but only this table grants access. */
export const PERMISSIONS = {
  'ingestion:create': ['admin', 'analyst'],
  'ingestion:read': ['admin', 'analyst', 'approver', 'viewer'],
  'conversation:read': ['admin', 'analyst', 'approver', 'viewer'],
  /** Start or cancel analysis runs. Runs may call a paid model provider, so viewers cannot. */
  'analysis:run': ['admin', 'analyst'],
  'analysis:read': ['admin', 'analyst', 'approver', 'viewer'],
  /** Replay dead-lettered tasks. */
  'analysis:admin': ['admin'],
  /** Ask the read-only, evidence-backed chat about this organization's data. */
  'chat:use': ['admin', 'analyst', 'approver', 'viewer'],
  /** Turn analytics into insights and ask the planner for an action proposal. */
  'actions:propose': ['admin', 'analyst'],
  /** Approve, reject, cancel or retry a proposed action. Approvers decide; analysts only propose. */
  'actions:approve': ['admin', 'approver'],
  /** Invite, remove and change the role of members. */
  'members:manage': ['admin'],
  /** Read the organization's audit trail. */
  'audit:read': ['admin'],
  /** Retention, export and deletion of the organization's data. */
  'data:manage': ['admin'],
} as const satisfies Record<string, readonly Role[]>;
export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

export const DemoLoginBody = z.object({
  email: z.email().max(254),
  /**
   * API clients (curl, tests) may ask for the token in the response body to use as a Bearer token.
   * The web app never does, so its token stays in an httpOnly cookie out of reach of page scripts.
   */
  issueBearerToken: z.boolean().optional(),
});
export type DemoLoginBody = z.infer<typeof DemoLoginBody>;

export const DemoUserDto = z.object({
  email: z.string(),
  displayName: z.string(),
  organizationName: z.string(),
  organizationSlug: z.string(),
  role: Role,
});
export type DemoUserDto = z.infer<typeof DemoUserDto>;

export const MeDto = z.object({
  user: z.object({ id: z.string(), email: z.string(), displayName: z.string() }),
  organization: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
  role: Role,
  permissions: z.array(z.string()),
  demoMode: z.boolean(),
  sessionExpiresAt: z.string(),
});
export type MeDto = z.infer<typeof MeDto>;
