import { AppError } from '@cie/contracts';
import { chargeFor, costOf, ProviderError, reservationSize, type BudgetGate, type PriceTable } from '@cie/providers';
import type { Prisma, PrismaClient } from '@prisma/client';

/** A reservation nobody settled within this time belongs to a process that died. Longer than any call with its retries. */
export const RESERVATION_TTL_MS = 15 * 60_000;
const MICROS = 1_000_000;
/** Rounded up. An amount too large for the counters is held at their limit, which is above every spending limit. */
const up = (usd: number) => BigInt(Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(usd * MICROS)));

export interface SpendingLimits {
  dailyCostUsd: number;
  monthlyCostUsd: number;
}

/** Sets an organization's limits. Setting them is also what allows paid calls at all. */
export async function setSpendingLimits(prisma: PrismaClient, organizationId: string, userId: string, limits: SpendingLimits): Promise<void> {
  const data = { dailyCostMicros: BigInt(Math.floor(limits.dailyCostUsd * MICROS)), monthlyCostMicros: BigInt(Math.floor(limits.monthlyCostUsd * MICROS)), updatedByUserId: userId, updatedAt: new Date() };
  await prisma.$transaction([
    prisma.organizationLimits.upsert({ where: { organizationId }, create: { organizationId, ...data }, update: data }),
    prisma.auditEvent.create({ data: { organizationId, actorType: 'user', actorId: userId, action: 'spending_limits_set', entityType: 'organization', entityId: organizationId, details: { ...limits } } }),
  ]);
}

export interface SpendingSummary {
  /** null: no limits set, so paid model calls are refused. */
  limits: SpendingLimits | null;
  day: { start: string; requests: number; tokens: number; costUsd: number };
  month: { start: string; requests: number; tokens: number; costUsd: number };
  /** Calls in flight; their worst case is already included above. */
  held: { calls: number; costUsd: number };
}

export async function spendingSummary(prisma: PrismaClient, organizationId: string, now = new Date()): Promise<SpendingSummary> {
  const day = now.toISOString().slice(0, 10);
  const month = `${day.slice(0, 7)}-01`;
  const [limits, usage, held] = await Promise.all([
    prisma.organizationLimits.findUnique({ where: { organizationId } }),
    prisma.organizationUsage.findMany({ where: { organizationId, OR: [{ period: 'D', periodStart: new Date(day) }, { period: 'M', periodStart: new Date(month) }] } }),
    prisma.llmReservation.aggregate({ where: { organizationId, status: 'held' }, _count: { _all: true }, _sum: { heldCostMicros: true } }),
  ]);
  const of = (period: string, start: string) => {
    const u = usage.find((x) => x.period === period);
    return { start, requests: u?.requests ?? 0, tokens: Number(u?.tokens ?? 0n), costUsd: Number(u?.costMicros ?? 0n) / MICROS };
  };
  return {
    limits: limits ? { dailyCostUsd: Number(limits.dailyCostMicros) / MICROS, monthlyCostUsd: Number(limits.monthlyCostMicros) / MICROS } : null,
    day: of('D', day),
    month: of('M', month),
    held: { calls: held._count._all, costUsd: Number(held._sum.heldCostMicros ?? 0n) / MICROS },
  };
}

/**
 * Holds an organization's daily and monthly spending limits across every process and run.
 *
 * Every paid call is reserved at its worst case before it is sent: the day and month rows are
 * updated with the limits in the WHERE clause, in one transaction with the reservation row, so
 * concurrent calls cannot together pass a limit. Without limits, or without a price for the model,
 * the call is refused; there is no default allowance and no other model to fall back to.
 */
export function organizationGate(prisma: PrismaClient, context: { organizationId: string; provider: string; prices: PriceTable; ttlMs?: number; now?: () => Date }): BudgetGate {
  const { prices } = context;
  return {
    async hold(model, estimatedInput, maxOutput) {
      const worst = reservationSize(estimatedInput, maxOutput);
      const worstUsd = costOf(prices, model, worst);
      if (worstUsd === null) throw new ProviderError('budget_exceeded', { issues: ['no price configured for the model'] });
      const r = await reserveSpending(prisma, { ...context, model, tokens: worst.inputTokens + worst.outputTokens, costUsd: worstUsd });
      return {
        settle: async (settledModel, usage, failure) => {
          const charged = chargeFor(usage, failure, worst);
          await r.settle({ tokens: charged.inputTokens + charged.outputTokens, costUsd: costOf(prices, settledModel, charged) ?? worstUsd });
        },
        release: () => r.release(),
      };
    },
  };
}

export interface SpendingHold {
  settle(charge: { tokens: number; costUsd: number }): Promise<void>;
  release(): Promise<void>;
}

/** Reserves an amount against the organization's limits, whatever it is for (tokens, or minutes of audio). */
export async function reserveSpending(prisma: PrismaClient, x: { organizationId: string; provider: string; model: string; tokens: number; costUsd: number; ttlMs?: number; now?: () => Date }): Promise<SpendingHold> {
  if (!Number.isFinite(x.costUsd) || x.costUsd < 0) throw new ProviderError('budget_exceeded', { issues: ['the cost of the call is not known'] });
  const { organizationId } = x;
  const cost = up(x.costUsd);
  const tokens = BigInt(Math.ceil(x.tokens));
  const day = (x.now?.() ?? new Date()).toISOString().slice(0, 10);
  const id = crypto.randomUUID();
  const refusal = await prisma
    .$transaction(async (tx): Promise<string | null> => {
      const [limits] = await tx.$queryRaw<Array<{ daily: bigint; monthly: bigint }>>`SELECT daily_cost_micros AS daily, monthly_cost_micros AS monthly FROM organization_limits WHERE organization_id = ${organizationId}::uuid`;
      if (!limits) return 'paid model calls are not enabled: no spending limits are set';
      for (const [period, start, limit] of [['D', day, limits.daily], ['M', `${day.slice(0, 7)}-01`, limits.monthly]] as const) {
        const reached = period === 'D' ? 'daily spending limit' : 'monthly spending limit';
        if (cost > limit) throw new LimitReached(reached);
        // The insert path is covered by the check above; the update path locks the row and re-checks.
        const updated = await tx.$executeRaw`
          INSERT INTO organization_usage (organization_id, period, period_start, requests, tokens, cost_micros) VALUES (${organizationId}::uuid, ${period}, ${start}::date, 1, ${tokens}, ${cost})
          ON CONFLICT (organization_id, period, period_start) DO UPDATE
            SET requests = organization_usage.requests + 1, tokens = organization_usage.tokens + EXCLUDED.tokens, cost_micros = organization_usage.cost_micros + EXCLUDED.cost_micros
            WHERE organization_usage.cost_micros + EXCLUDED.cost_micros <= ${limit}`;
        if (updated !== 1) throw new LimitReached(reached);
      }
      await tx.llmReservation.create({ data: { id, organizationId, provider: x.provider, model: x.model.slice(0, 128), status: 'held', heldTokens: tokens, heldCostMicros: cost, day: new Date(day), expiresAt: new Date(Date.now() + (x.ttlMs ?? RESERVATION_TTL_MS)) } });
      return null;
    })
    .catch((error: unknown) => {
      if (error instanceof LimitReached) return error.message;
      throw error;
    });
  if (refusal) throw new ProviderError('budget_exceeded', { issues: [refusal] });
  return {
    settle: (c) => closeWithRetry(prisma, id, 'settled', { tokens: BigInt(Math.ceil(c.tokens)), cost: up(c.costUsd), requests: 1 }),
    release: () => closeWithRetry(prisma, id, 'released', { tokens: 0n, cost: 0n, requests: 0 }),
  };
}

class LimitReached extends Error {}

/**
 * held → settled, released or expired, exactly once: the status change and the correction of the day
 * and month rows are one transaction, and only the call that changes the status makes the correction.
 *
 * An expired reservation was charged at its worst case because its process seemed dead. If the call
 * finishes after all (a transcription may take longer than the expiry time), what it reports is
 * better than the assumption, so expired → settled or released corrects it, also once (P411).
 */
async function close(prisma: PrismaClient, id: string, status: 'settled' | 'released' | 'expired', charge: { tokens: bigint; cost: bigint; requests: 0 | 1 }): Promise<boolean> {
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const [r] = await tx.$queryRaw<Array<{ organization_id: string; held_tokens: bigint; held_cost_micros: bigint; day: Date }>>`
      UPDATE llm_reservations SET status = ${status}, charged_tokens = ${charge.tokens}, charged_cost_micros = ${charge.cost}, settled_at = now()
      WHERE id = ${id}::uuid AND status = ANY(${status === 'expired' ? ['held'] : ['held', 'expired']}::text[]) RETURNING organization_id, held_tokens, held_cost_micros, day`;
    if (!r) return false;
    const day = r.day.toISOString().slice(0, 10);
    // The period the call was reserved in is charged, even if midnight has passed. Same row order as hold().
    for (const [period, start] of [['D', day], ['M', `${day.slice(0, 7)}-01`]] as const) {
      await tx.$executeRaw`
        UPDATE organization_usage SET tokens = GREATEST(0, tokens - ${r.held_tokens} + ${charge.tokens}), cost_micros = GREATEST(0, cost_micros - ${r.held_cost_micros} + ${charge.cost}), requests = GREATEST(0, requests - ${1 - charge.requests})
        WHERE organization_id = ${r.organization_id}::uuid AND period = ${period} AND period_start = ${start}::date`;
    }
    return true;
  });
}

/**
 * A settlement that cannot be written must not lose the answer that was paid for: it is retried
 * briefly, and otherwise the reservation stays held at its worst case until expiry settles it.
 */
async function closeWithRetry(prisma: PrismaClient, id: string, status: 'settled' | 'released', charge: { tokens: bigint; cost: bigint; requests: 0 | 1 }): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await close(prisma, id, status, charge);
      return;
    } catch {
      if (attempt < 3) await new Promise((r) => setTimeout(r, 50 * 4 ** attempt));
    }
  }
}

/** Settles reservations whose process died, at their worst case: the provider may have billed the call. */
export async function expireReservations(prisma: PrismaClient, limit = 200): Promise<number> {
  const due = await prisma.llmReservation.findMany({ where: { status: 'held', expiresAt: { lt: new Date() } }, select: { id: true, heldTokens: true, heldCostMicros: true }, take: limit });
  let expired = 0;
  for (const r of due) if (await close(prisma, r.id, 'expired', { tokens: r.heldTokens, cost: r.heldCostMicros, requests: 1 })) expired++;
  return expired;
}

/** Refuses work early, with a clear message, when an organization could not pay for a single call. */
export async function assertPaidCallsAllowed(prisma: PrismaClient, organizationId: string, provider: string, model: string, prices: PriceTable): Promise<void> {
  if (provider === 'mock') return;
  if (costOf(prices, model, { inputTokens: 1, outputTokens: 1 }) === null) throw new AppError('validation_failed', `No price is configured for model ${model}, so paid calls are refused.`);
  const s = await spendingSummary(prisma, organizationId);
  if (!s.limits) throw new AppError('forbidden', 'Paid model calls are not enabled. An administrator must set daily and monthly spending limits first.');
  if (s.day.costUsd >= s.limits.dailyCostUsd || s.month.costUsd >= s.limits.monthlyCostUsd) throw new AppError('conflict', 'The spending limit for this period has been reached.');
}
