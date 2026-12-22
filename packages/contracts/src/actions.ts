import { z } from 'zod';
import { Count, Instant } from './common';
import { DifferenceDto, RateDto } from './intelligence';
import { defineStateMachine } from './state-machine';

/** Mock actions only: nothing here reaches a real external system. */
export const ACTION_TYPES = ['support_ticket', 'internal_task', 'sales_coaching'] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

export const TEAMS = ['Billing Support', 'Technical Support', 'Retention', 'Sales', 'Quality'] as const;
const Text = (max: number) => z.string().trim().min(1).max(max);

/** Payload per action type: strict, bounded, no free-form targets (no URLs, emails or people). */
export const ActionPayloads = {
  support_ticket: z.object({ title: Text(120), body: Text(1_000), team: z.enum(TEAMS), priority: z.enum(['low', 'medium', 'high']) }).strict(),
  internal_task: z.object({ title: Text(120), body: Text(1_000), team: z.enum(TEAMS), dueInDays: z.number().int().min(1).max(30) }).strict(),
  sales_coaching: z.object({ title: Text(120), recommendation: Text(1_000), team: z.literal('Sales'), focusTopic: z.string().regex(/^[a-z][a-z0-9_]{1,48}$/) }).strict(),
} as const;

export const ACTION_STATUSES = [
  'proposed',
  'validated',
  'rejected_by_validator',
  'pending_approval',
  'approved',
  'rejected',
  'expired',
  'cancelled',
  'executing',
  'executed',
  'failed',
] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

/**
 * A proposal can only reach execution through a human approval; it can expire or be cancelled
 * while waiting; a failed execution may be retried or cancelled. Executed is final.
 */
export const actionProposalMachine = defineStateMachine<ActionStatus>({
  name: 'ActionProposal',
  states: ACTION_STATUSES,
  initial: 'proposed',
  transitions: {
    proposed: ['validated', 'rejected_by_validator'],
    validated: ['pending_approval'],
    rejected_by_validator: [],
    pending_approval: ['approved', 'rejected', 'expired', 'cancelled'],
    approved: ['executing', 'cancelled'],
    rejected: [],
    expired: [],
    cancelled: [],
    executing: ['executed', 'failed'],
    executed: [],
    failed: ['executing', 'cancelled'],
  },
  terminal: ['rejected_by_validator', 'rejected', 'expired', 'cancelled', 'executed'],
});

export const INSIGHT_KINDS = ['topic_rising', 'high_unresolved_rate'] as const;

export const InsightDto = z.object({
  id: z.string(),
  kind: z.enum(INSIGHT_KINDS),
  title: z.string(),
  description: z.string(),
  /** confirmed: significant with enough support; hypothesis: worth a look, not established. */
  status: z.enum(['confirmed', 'hypothesis']),
  basis: z.object({ from: Instant, to: Instant, minSupport: Count, rate: RateDto.optional(), change: DifferenceDto.optional(), group: z.string().optional(), topic: z.string().optional(), product: z.string().optional(), region: z.string().optional() }),
  evidence: z.array(z.object({ conversationId: z.string(), externalId: z.string(), segmentId: z.string(), quote: z.string() })),
  createdAt: Instant,
});
export type InsightDto = z.infer<typeof InsightDto>;

export const AuditEventDto = z.object({
  id: z.string(),
  actorType: z.enum(['user', 'agent', 'system']),
  actorId: z.string().nullable(),
  action: z.string(),
  fromStatus: z.string().nullable(),
  toStatus: z.string().nullable(),
  details: z.unknown(),
  createdAt: Instant,
});

export const ActionProposalDto = z.object({
  id: z.string(),
  insightId: z.string(),
  actionType: z.enum(ACTION_TYPES),
  payload: z.record(z.string(), z.unknown()),
  rationale: z.string(),
  status: z.enum(ACTION_STATUSES),
  validation: z.object({ passed: z.boolean(), problems: z.array(z.string()) }),
  proposedBy: z.object({ agent: z.string(), provider: z.string(), model: z.string() }),
  expiresAt: Instant,
  decidedBy: z.string().nullable(),
  decidedAt: Instant.nullable(),
  decisionNote: z.string().nullable(),
  execution: z.object({ status: z.string(), attempt: Count, result: z.unknown(), errorCode: z.string().nullable() }).nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});
export type ActionProposalDto = z.infer<typeof ActionProposalDto>;

export const ActionDetailDto = ActionProposalDto.extend({ audit: z.array(AuditEventDto), insight: InsightDto });
export type ActionDetailDto = z.infer<typeof ActionDetailDto>;

export const DecisionBody = z.object({ note: z.string().trim().max(500).optional() }).strict();
export const RejectBody = z.object({ note: z.string().trim().min(1).max(500) }).strict();
