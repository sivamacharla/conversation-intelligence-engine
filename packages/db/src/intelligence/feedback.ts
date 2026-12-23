import { sanitizeFreeText } from '@cie/agents';
import { AppError, wilson, type FeedbackBody, type FeedbackDto, type FeedbackSummaryDto } from '@cie/contracts';
import type { Prisma, PrismaClient } from '@prisma/client';
import { RunConfig } from '../analysis/config';
import { lockConversations } from '../deletion';

/** What produced the target output, recorded with the feedback for comparison across versions. */
async function producedBy(prisma: Prisma.TransactionClient, organizationId: string, userId: string, body: FeedbackBody): Promise<{ promptVersion: string | null; provider: string | null; model: string | null }> {
  if (body.targetType === 'extraction_field' || body.targetType === 'topic_assignment') {
    const extraction =
      body.targetType === 'extraction_field'
        ? await prisma.extraction.findFirst({ where: { id: body.targetId, organizationId }, include: { run: { select: { config: true } } } })
        : (await prisma.topicAssignment.findFirst({ where: { id: body.targetId, organizationId }, include: { extraction: { include: { run: { select: { config: true } } } } } }))?.extraction;
    if (!extraction) throw new AppError('not_found', 'Feedback target not found.');
    const config = RunConfig.safeParse(extraction.run.config);
    return { promptVersion: extraction.schemaVersion, provider: config.success ? config.data.provider : null, model: config.success ? config.data.model : null };
  }
  if (body.targetType === 'insight') {
    if (!(await prisma.insight.findFirst({ where: { id: body.targetId, organizationId }, select: { id: true } }))) throw new AppError('not_found', 'Feedback target not found.');
    return { promptVersion: 'analytics.v1', provider: null, model: null };
  }
  // chat_message: an assistant answer in one of the user's own threads.
  const m = await prisma.chatMessage.findFirst({ where: { id: body.targetId, organizationId, role: 'assistant', thread: { userId } } });
  if (!m) throw new AppError('not_found', 'Feedback target not found.');
  return { promptVersion: m.promptVersion, provider: m.provider, model: m.model };
}

const toDto = (f: { id: string; targetType: string; targetId: string; field: string; verdict: string; correctedValue: string | null; promptVersion: string | null; provider: string | null; model: string | null; createdAt: Date; updatedAt: Date }): FeedbackDto => ({
  id: f.id,
  targetType: f.targetType as FeedbackDto['targetType'],
  targetId: f.targetId,
  field: f.field || null,
  verdict: f.verdict as FeedbackDto['verdict'],
  correctedValue: f.correctedValue,
  promptVersion: f.promptVersion,
  provider: f.provider,
  model: f.model,
  createdAt: f.createdAt.toISOString(),
  updatedAt: f.updatedAt.toISOString(),
});

/**
 * Records (or updates) one user's feedback on one output. Corrections and notes are redacted like
 * any other free text. Nothing is retrained or changed automatically: feedback is evidence for
 * people reviewing prompt and model versions.
 */
export async function submitFeedback(prisma: PrismaClient, organizationId: string, userId: string, body: FeedbackBody): Promise<FeedbackDto> {
  return prisma.$transaction((tx) => storeFeedback(tx, organizationId, userId, body));
}

/** The target stays locked until the feedback is stored, so a deletion happening now either waits and clears it, or is seen here (P404). */
async function storeFeedback(prisma: Prisma.TransactionClient, organizationId: string, userId: string, body: FeedbackBody): Promise<FeedbackDto> {
  if (body.targetType === 'chat_message') await prisma.$executeRaw`SELECT 1 FROM chat_messages WHERE id = ${body.targetId}::uuid AND organization_id = ${organizationId}::uuid FOR SHARE`;
  else if (body.targetType === 'insight') await prisma.$executeRaw`SELECT 1 FROM insights WHERE id = ${body.targetId}::uuid AND organization_id = ${organizationId}::uuid FOR SHARE`;
  else {
    const where = { id: body.targetId, organizationId };
    const target = body.targetType === 'extraction_field' ? await prisma.extraction.findFirst({ where, select: { conversationId: true } }) : await prisma.topicAssignment.findFirst({ where, select: { conversationId: true } });
    if (target) await lockConversations(prisma, organizationId, [target.conversationId]);
  }
  const origin = await producedBy(prisma, organizationId, userId, body);
  const data = {
    verdict: body.verdict,
    correctedValue: body.correctedValue ? sanitizeFreeText(body.correctedValue, 300) : null,
    note: body.note ? sanitizeFreeText(body.note, 500) : null,
    ...origin,
  };
  const row = await prisma.feedback.upsert({
    where: { organizationId_userId_targetType_targetId_field: { organizationId, userId, targetType: body.targetType, targetId: body.targetId, field: body.field ?? '' } },
    create: { organizationId, userId, targetType: body.targetType, targetId: body.targetId, field: body.field ?? '', ...data },
    update: data,
  });
  return toDto(row);
}

/** Feedback per producing version, with the share marked correct or helpful and its interval. */
export async function feedbackSummary(prisma: PrismaClient, organizationId: string): Promise<FeedbackSummaryDto> {
  const rows = await prisma.feedback.groupBy({ by: ['targetType', 'promptVersion', 'provider', 'model', 'verdict'], where: { organizationId }, _count: { _all: true } });
  const groups = new Map<string, FeedbackSummaryDto['groups'][number]>();
  for (const r of rows) {
    const key = JSON.stringify([r.targetType, r.promptVersion, r.provider, r.model]);
    const g = groups.get(key) ?? { targetType: r.targetType as FeedbackDto['targetType'], promptVersion: r.promptVersion, provider: r.provider, model: r.model, total: 0, byVerdict: {}, positive: wilson(0, 0) };
    g.total += r._count._all;
    g.byVerdict[r.verdict] = (g.byVerdict[r.verdict] ?? 0) + r._count._all;
    groups.set(key, g);
  }
  for (const g of groups.values()) g.positive = wilson((g.byVerdict.correct ?? 0) + (g.byVerdict.helpful ?? 0), g.total, 10);
  return { groups: [...groups.values()].sort((a, b) => a.targetType.localeCompare(b.targetType) || (a.promptVersion ?? '').localeCompare(b.promptVersion ?? '')) };
}

/**
 * Extraction-field feedback as evaluation cases (JSON lines): the conversation, the field, what the
 * model said, the reviewer's verdict and correction, and the producing version. For building a
 * reviewed evaluation set from synthetic data; it changes nothing by itself.
 */
export async function exportFeedbackDataset(prisma: PrismaClient, organizationId: string): Promise<string> {
  const rows = await prisma.feedback.findMany({ where: { organizationId, targetType: 'extraction_field' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 10_000 });
  const extractions = await prisma.extraction.findMany({ where: { organizationId, id: { in: rows.map((r) => r.targetId) } }, include: { conversation: { select: { externalId: true } } } });
  const byId = new Map(extractions.map((e) => [e.id, e]));
  return rows
    .map((r) => {
      const e = byId.get(r.targetId);
      const field = (e?.fields as Record<string, { value?: unknown; status?: string }> | undefined)?.[r.field];
      return JSON.stringify({ conversation: e?.conversation.externalId ?? null, extractionId: r.targetId, field: r.field, modelStatus: field?.status ?? null, modelValue: field?.value ?? null, verdict: r.verdict, correctedValue: r.correctedValue, promptVersion: r.promptVersion, provider: r.provider, model: r.model });
    })
    .join('\n');
}

export type FeedbackWhere = Prisma.FeedbackWhereInput;
